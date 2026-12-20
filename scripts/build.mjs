import { globSync, readFileSync } from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import vue from '@vitejs/plugin-vue';
import { Features } from 'lightningcss';
import { build } from 'vite';

// These modules share the host's runtime and are provided by its browser import map.
const external = ['vue', 'vue-i18n', 'nexus-terminal/browser', 'nexus-terminal/browser/ui'];

for (const file of globSync('plugins/*/package.json').sort()) {
	const root = dirname(resolve(file));
	const name = basename(root);
	const manifest = JSON.parse(readFileSync(file, 'utf8'));
	if (!manifest.nexus.entry.frontend) continue;
	console.log('Building', name);
	const [{ output }] = await build({
		root,
		base: './',
		define: { 'process.env.NODE_ENV': JSON.stringify('production') },
		publicDir: false,
		logLevel: 'warn',
		plugins: [
			vue(),
			{
				name: 'plugin-entry-stylesheet',
				enforce: 'post',

				generateBundle(_, bundle) {
					if (!bundle['index.css']) return;
					for (const chunk of Object.values(bundle)) {
						if (chunk.type === 'chunk' && chunk.isEntry)
							chunk.code += "\nexport const stylesheet = new URL('index.css', import.meta.url).href;\n";
					}
				},
			},
		],
		// Plugins inherit color-scheme, never the host minifier's private theme variables.
		css: { lightningcss: { exclude: Features.LightDark } },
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
		// Catch indirect imports through shared helpers and lazy chunks too.
		for (const id of Object.keys(chunk.modules)) {
			const [owner, source, layer] = relative(resolve('plugins'), id).split(sep);
			if (
				owner !== name &&
				source === 'src' &&
				(layer === 'browser' ||
					Object.hasOwn(manifest.nexus.optionalServices ?? {}, '@nexus-terminal/' + owner))
			) {
				throw new Error(name + ': bundled another plugin implementation ' + id);
			}
		}
		for (const id of [...chunk.imports, ...chunk.dynamicImports]) {
			if (!files.has(id) && !external.includes(id)) throw new Error(name + ': unresolved browser import ' + id);
		}
		if (chunk.isEntry && !chunk.exports.includes('activate')) throw new Error(name + ': missing activate export');
	}
}
