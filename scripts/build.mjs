import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vue from '@vitejs/plugin-vue';
import { build } from 'vite';

// These modules share the host's runtime and are provided by its browser import map.
const external = ['vue', 'vue-i18n', 'nexus-terminal/browser', 'nexus-terminal/browser/ui'];

for (const name of readdirSync('plugins').sort()) {
	const root = resolve('plugins', name);
	const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
	if (!manifest.nexus.entry.frontend) continue;
	console.log('Building', name);
	const [{ output }] = await build({
		root,
		base: './',
		define: { 'process.env.NODE_ENV': JSON.stringify('production') },
		publicDir: false,
		logLevel: 'warn',
		plugins: [vue()],
		build: {
			target: 'es2022',
			outDir: resolve(root, 'dist/browser'),
			assetsDir: '',
			emptyOutDir: true,
			license: { fileName: 'third-party-licenses.md' },
			lib: {
				entry: { index: resolve(root, 'src/browser/index.ts') },
				cssFileName: 'index',
				formats: ['es'],
			},
			rolldownOptions: { external, output: { minify: { codegen: true } } },
		},
	});

	// Fail the build if a runtime import would fall through the host's import map.
	const files = new Set(output.map((item) => item.fileName));
	for (const chunk of output) {
		if (chunk.type !== 'chunk') continue;
		for (const id of [...chunk.imports, ...chunk.dynamicImports]) {
			if (!files.has(id) && !external.includes(id)) throw new Error(name + ': unresolved browser import ' + id);
		}
		if (chunk.isEntry && !chunk.exports.includes('activate')) throw new Error(name + ': missing activate export');
	}
}
