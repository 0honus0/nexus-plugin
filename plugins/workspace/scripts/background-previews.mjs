import { writeFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { createTerminalBackgroundDocument } from '../src/browser/appearance/terminal-background-document.ts';
import { terminalBackgroundPresets } from '../src/shared/terminal-background-presets.ts';

// One row per preset, with a transparent second column for user-supplied photos.
const width = 256,
	height = 100;
const browser = await chromium.launch();
try {
	const page = await browser.newPage({
		viewport: { width: 2 * width, height: height * terminalBackgroundPresets.length },
	});
	const sources = terminalBackgroundPresets.flatMap(({ html }) =>
		[false, true].map((imageVisible) => createTerminalBackgroundDocument({ html, imageVisible, compact: true })),
	);
	await page.evaluate(
		async ({ sources, width, height }) => {
			document.body.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;margin:0';
			await Promise.all(
				sources.map(
					(src) =>
						new Promise((resolve) => {
							const frame = document.createElement('iframe');
							frame.width = String(width);
							frame.height = String(height);
							frame.style.border = '0';
							frame.sandbox = 'allow-scripts';
							frame.onload = () => resolve();
							frame.srcdoc = src;
							document.body.append(frame);
						}),
				),
			);
		},
		{ sources, width, height },
	);
	const png = await page.screenshot({ omitBackground: true });
	const webp = await page.evaluate(
		async (source) => {
			const image = new Image();
			image.src = source;
			await image.decode();
			const canvas = document.createElement('canvas');
			canvas.width = image.width;
			canvas.height = image.height;
			canvas.getContext('2d').drawImage(image, 0, 0);
			return canvas.toDataURL('image/webp', 0.78).split(',')[1];
		},
		'data:image/png;base64,' + png.toString('base64'),
	);
	await writeFile(
		new URL('../src/browser/appearance/background-previews.webp', import.meta.url),
		Buffer.from(webp, 'base64'),
	);
} finally {
	await browser.close();
}
