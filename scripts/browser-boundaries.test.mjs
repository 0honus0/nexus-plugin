import assert from 'node:assert/strict';
import { glob, readdir, readFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { parse } from 'vue/compiler-sfc';

const root = resolve(import.meta.dirname, '..');

const json = async (path) => JSON.parse(await readFile(join(root, path), 'utf8'));

function typeOnlyImports(script) {
	const positions = new Set();
	const tree = ts.createSourceFile('script.ts', script, ts.ScriptTarget.Latest);

	function visit(node) {
		if (
			(ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) ||
			(ts.isExportDeclaration(node) && node.isTypeOnly && node.moduleSpecifier)
		) {
			positions.add(node.moduleSpecifier.getStart(tree));
		} else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
			positions.add(node.argument.literal.getStart(tree));
		}
		ts.forEachChild(node, visit);
	}

	visit(tree);
	return positions;
}

function browserImports(file, source) {
	const vue = file.endsWith('.vue') ? parse(source, { filename: file }).descriptor : undefined;
	const script = vue
		? [vue.script?.content, vue.scriptSetup?.content].join('\n')
		: file.endsWith('.css')
			? ''
			: source;
	const { importedFiles } = ts.preProcessFile(script, true, true);
	// One specifier may appear both as a type import and as a runtime import.
	const types = importedFiles.some(({ fileName }) => fileName.startsWith('@nexus-terminal/'))
		? typeOnlyImports(script)
		: undefined;
	const imports = importedFiles.map(({ fileName, pos }) => ({ id: fileName, typeOnly: types?.has(pos) ?? false }));
	if (vue?.script?.src) imports.push({ id: vue.script.src, typeOnly: false });
	const styles = vue?.styles ?? (file.endsWith('.css') ? [{ content: source }] : []);
	for (const style of styles) {
		if (style.src) imports.push({ id: style.src, typeOnly: false });
		for (const [, id] of style.content.matchAll(/@import\s+(?:url\(\s*)?['"]?([^'")\s;]+)/gu))
			imports.push({ id, typeOnly: false });
	}
	return imports;
}

test('boundary checks include external Vue blocks and CSS imports', () => {
	const vue = '<script src="./app.ts"></script><style src="./app.css"></style><style>@import "../other.css";</style>';
	assert.deepEqual(
		browserImports('App.vue', vue).map(({ id }) => id),
		['./app.ts', './app.css', '../other.css'],
	);
	assert.deepEqual(browserImports('app.css', '@import url("../external.css");'), [
		{ id: '../external.css', typeOnly: false },
	]);
});

function allowsContract(paths, manifest, { id, typeOnly }) {
	if (!Object.hasOwn(paths, id)) return false;
	if (!manifest) return typeOnly;
	const provider = id.split('/').slice(0, 2).join('/');
	return (
		Object.hasOwn(manifest.nexus.dependsOn ?? {}, provider) ||
		(typeOnly && Object.hasOwn(manifest.nexus.optionalServices ?? {}, provider))
	);
}

test('shared code and optional consumers can only import public contract types', () => {
	const provider = '@nexus-terminal/provider';
	const id = provider + '/api';
	const paths = { [id]: ['./api.ts'] };
	const optional = { nexus: { optionalServices: { [provider]: '~1.2.3' } } };
	const required = { nexus: { dependsOn: { [provider]: '~1.2.3' } } };
	const vue = `<script setup lang="ts">
		import type { Api } from '${id}';
		import '${id}';
	</script>`;
	const [typeImport, sideEffect] = browserImports('App.vue', vue);
	const types = browserImports('types.ts', `export type { Api } from '${id}'; type Other = import('${id}').Api;`);
	const runtime = browserImports(
		'runtime.ts',
		`
		import { type Api } from '${id}';
		import { Api } from '${id}';
		import('${id}');
		require('${id}');
		export { Api } from '${id}';
	`,
	);
	assert.equal(types.length, 2);
	assert.equal(runtime.length, 5);
	for (const manifest of [undefined, optional]) {
		for (const item of [typeImport, ...types]) assert.equal(allowsContract(paths, manifest, item), true);
		for (const item of [sideEffect, ...runtime]) assert.equal(allowsContract(paths, manifest, item), false);
		assert.equal(allowsContract(paths, manifest, { id: provider + '/private', typeOnly: true }), false);
	}
	assert.equal(allowsContract(paths, { nexus: {} }, typeImport), false);
	assert.equal(allowsContract(paths, required, runtime[1]), true);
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
			for (const item of browserImports(file, source)) {
				const { id } = item;
				if (id.startsWith('.')) {
					const to = relative(root, resolve(dirname(file), id))
						.split(sep)
						.join('/');
					if (to.startsWith('shared/browser/')) continue;
					if (manifest && (to.startsWith(folder + '/browser/') || to.startsWith(folder + '/shared/')))
						continue;
				} else if (id.startsWith('@nexus-terminal/')) {
					if (allowsContract(paths, manifest, item)) continue;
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
