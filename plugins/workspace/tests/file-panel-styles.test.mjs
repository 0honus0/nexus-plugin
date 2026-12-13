import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parse } from 'vue/compiler-sfc';

async function privateClasses(plugin) {
	const root = resolve(import.meta.dirname, '../../', plugin, 'src/browser');
	const styled = new Set();
	const used = new Set();
	for (const path of await readdir(root, { recursive: true })) {
		if (!/\.(vue|css)$/u.test(path)) continue;
		const source = await readFile(join(root, path), 'utf8');
		const vue = path.endsWith('.vue') ? parse(source, { filename: path }).descriptor : undefined;
		const css = vue ? vue.styles.map((style) => style.content).join('\n') : source;
		for (const [, name] of css.matchAll(/\.((?:workspace|file)-[\w-]+)/gu)) styled.add(name);
		const template = vue?.template?.content ?? '';
		for (const name of template.match(/\b(?:workspace|file)-[\w-]+/gu) ?? []) used.add(name);
	}
	return { styled, used };
}

test('workspace and file manager do not style each other’s private classes', async () => {
	const workspace = await privateClasses('workspace');
	const files = await privateClasses('file-manager');
	for (const [owner, other] of [
		[workspace, files],
		[files, workspace],
	]) {
		assert.deepEqual(
			[...owner.styled].filter((name) => other.styled.has(name) || other.used.has(name)),
			[],
		);
	}
});
