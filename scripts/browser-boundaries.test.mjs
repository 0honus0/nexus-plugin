import assert from 'node:assert/strict';
import { glob, readdir, readFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { parse } from 'vue/compiler-sfc';

const root = resolve(import.meta.dirname, '..');

const json = async (path) => JSON.parse(await readFile(join(root, path), 'utf8'));

function browserImports(file, source) {
	const vue = file.endsWith('.vue') ? parse(source, { filename: file }).descriptor : undefined;
	const script = vue
		? [vue.script?.content, vue.scriptSetup?.content].join('\n')
		: file.endsWith('.css')
			? ''
			: source;
	const imports = ts.preProcessFile(script, true, true).importedFiles.map(({ fileName }) => fileName);
	if (vue?.script?.src) imports.push(vue.script.src);
	const styles = vue?.styles ?? (file.endsWith('.css') ? [{ content: source }] : []);
	for (const style of styles) {
		if (style.src) imports.push(style.src);
		for (const [, id] of style.content.matchAll(/@import\s+(?:url\(\s*)?['"]?([^'")\s;]+)/gu)) imports.push(id);
	}
	return imports;
}

test('boundary checks include external Vue blocks and CSS imports', () => {
	const vue = '<script src="./app.ts"></script><style src="./app.css"></style><style>@import "../other.css";</style>';
	assert.deepEqual(browserImports('App.vue', vue), ['./app.ts', './app.css', '../other.css']);
	assert.deepEqual(browserImports('app.css', '@import url("../external.css");'), ['../external.css']);
});

test('browser imports stay inside the plugin, its declared contracts and shared browser code', async () => {
	const {
		compilerOptions: { paths },
	} = await json('tsconfig.json');
	const violations = [];

	async function scan(folder, manifest) {
		const dir = join(root, folder);
		for (const path of await readdir(dir, { recursive: true })) {
			if (!/\.(?:[cm]?[jt]s|vue|css)$/u.test(path)) continue;
			const file = join(dir, path);
			const from = relative(root, file).split(sep).join('/');
			const source = await readFile(file, 'utf8');
			for (const id of browserImports(file, source)) {
				if (id.startsWith('.')) {
					const to = relative(root, resolve(dirname(file), id))
						.split(sep)
						.join('/');
					if (to.startsWith('shared/browser/')) continue;
					if (manifest && (to.startsWith(folder + '/browser/') || to.startsWith(folder + '/shared/')))
						continue;
				} else if (id.startsWith('@nexus-terminal/')) {
					const provider = id.split('/').slice(0, 2).join('/');
					if (
						Object.hasOwn(paths, id) &&
						(!manifest || Object.hasOwn(manifest.nexus.dependsOn ?? {}, provider))
					)
						continue;
				} else if (!isBuiltin(id) && !id.startsWith('node:') && !id.startsWith('/')) continue;
				violations.push(from + ' → ' + id);
			}
		}
	}

	await scan('shared/browser');
	for await (const file of glob('plugins/*/package.json', { cwd: root })) {
		await scan(dirname(file).split(sep).join('/') + '/src', await json(file));
	}
	assert.deepEqual(violations, []);
});
