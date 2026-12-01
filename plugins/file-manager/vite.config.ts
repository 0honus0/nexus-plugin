import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// Vite library builds inline fonts by default. Keep Monaco's icon font demand-loaded by the browser.
const codicon = new URL('base/browser/ui/codicons/codicon/codicon.ttf', import.meta.resolve('monaco-editor'));
const pdfDistribution = new URL('../', import.meta.resolve('pdfjs-dist'));

export default defineConfig({
	build: { assetsDir: '' },
	resolve: {
		alias: { './codicon.ttf': fileURLToPath(codicon) + '?no-inline' },
	},
	plugins: [
		{
			name: 'nexus-pdf-assets',

			apply: (_config, { command, isSsrBuild }) => command === 'build' && !isSsrBuild,

			generateBundle() {
				for (const [source, target] of [
					['build/pdf.worker.min.mjs', 'pdf.wasm.worker.mjs'],
					['web/pdf_viewer.css', 'pdf-assets/pdf_viewer.css'],
					...['cmaps', 'standard_fonts', 'web/images'].flatMap((directory) =>
						readdirSync(new URL(directory + '/', pdfDistribution)).map((name) => [
							`${directory}/${name}`,
							`pdf-assets/${directory.replace('web/', '')}/${name}`,
						]),
					),
					...[
						'jbig2.wasm',
						'openjpeg.wasm',
						'LICENSE_JBIG2',
						'LICENSE_PDFJS_JBIG2',
						'LICENSE_OPENJPEG',
						'LICENSE_PDFJS_OPENJPEG',
					].map((name) => ['wasm/' + name, 'pdf-assets/wasm/' + name]),
				]) {
					const sourceBytes = readFileSync(new URL(source, pdfDistribution));
					this.emitFile({
						type: 'asset',
						fileName: target,
						source:
							target === 'pdf-assets/pdf_viewer.css'
								? `@scope (.pdf-preview__scroller) {\n${sourceBytes.toString().replaceAll(/^:root\b/gmu, ':scope')}\n}`
								: sourceBytes,
					});
				}
			},
		},
	],
});
