import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('browser library assets resolve alongside the entry for any plugin name', async (context) => {
	const directory = await mkdtemp(join(tmpdir(), 'nexus-browser-build-'));
	context.after(() => rm(directory, { recursive: true, force: true }));
	await mkdir(join(directory, 'node_modules/.bin'), { recursive: true });
	const dependencies = new URL('../../node_modules/', import.meta.url);
	await Promise.all([
		symlink(fileURLToPath(new URL('vite', dependencies)), join(directory, 'node_modules/vite'), 'dir'),
		symlink(
			fileURLToPath(new URL('vue-tsc/bin/vue-tsc.js', dependencies)),
			join(directory, 'node_modules/.bin/vue-tsc'),
		),
	]);
	const plugin = '@nexus-fixture/resource-plugin';
	const entry = 'dist/browser/index.js';
	const glyph = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h4v4H0z"/></svg>';
	const files = {
		'.npmrc': 'verify-deps-before-run=false\n',
		'package.json': JSON.stringify({
			name: plugin,
			version: '1.0.0',
			type: 'module',
			nexus: { entry: { frontend: entry } },
		}),
		'tsconfig.build.json': JSON.stringify({
			compilerOptions: {
				module: 'ESNext',
				moduleResolution: 'Bundler',
				types: ['vite/client'],
				declaration: true,
				emitDeclarationOnly: true,
				rootDir: 'src',
				outDir: 'dist/types',
			},
			include: ['src'],
		}),
		'src/browser/glyph.svg': glyph,
		'src/browser/style.css': '.fixture { background: url("./glyph.svg?no-inline") }',
		'src/browser/index.ts': `import './style.css';
export { default as image } from './glyph.svg?no-inline';
export { marker } from './iron-remote-desktop-rdp/iron-remote-desktop-rdp.js';`,
		'src/browser/iron-remote-desktop-rdp/iron-remote-desktop-rdp.js': 'export const marker = "fixture";',
		'src/browser/iron-remote-desktop-rdp/iron-remote-desktop-rdp.d.ts': 'export const marker: string;',
		'dist/types/stale.d.ts': 'export declare const stale: string;',
		'dist/preserved.txt': glyph,
	};
	await Promise.all(
		['src/browser/iron-remote-desktop-rdp', 'dist/types'].map((path) =>
			mkdir(join(directory, path), { recursive: true }),
		),
	);
	await Promise.all(Object.entries(files).map(([path, content]) => writeFile(join(directory, path), content)));
	execFileSync(process.execPath, [fileURLToPath(new URL('../build-plugin.mjs', import.meta.url))], {
		cwd: directory,
		stdio: 'inherit',
	});

	const { image, marker } = await import(pathToFileURL(join(directory, entry)).href);
	assert.equal(marker, 'fixture');
	assert.match(await readFile(join(directory, 'dist/types/browser/index.d.ts'), 'utf8'), /marker/u);
	await assert.rejects(() => readFile(join(directory, 'dist/types/stale.d.ts')), { code: 'ENOENT' });
	assert.equal(await readFile(join(directory, 'dist/preserved.txt'), 'utf8'), glyph);
	assert.equal(await readFile(new URL(image), 'utf8'), glyph);
	const css = await readFile(join(directory, 'dist/browser/index.css'), 'utf8');
	const revision = new URL(
		`/api/marketplace/frontends/${encodeURIComponent(plugin)}/revision/`,
		'https://nexus.test',
	);
	const reference = /url\(["']?([^"')]+)["']?\)/u.exec(css)?.[1];
	assert.ok(reference);
	assert.equal(new URL(reference, new URL('index.css', revision)).href, new URL('glyph.svg', revision).href);
});
