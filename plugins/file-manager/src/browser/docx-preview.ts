import { renderAsync } from 'docx-preview';
import { checkOfficeArchive } from './office-archive.js';
import scrollportStyle from './preview-scrollport.css?inline';

const embeddedImage = /^data:image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon);base64,/iu;
const pageMargin = 16;

export interface DocxPreview {
	html: string;
	fitWidth: number;
}

export async function renderDocxPreview(bytes: ArrayBuffer, signal: AbortSignal): Promise<DocxPreview> {
	await checkOfficeArchive(bytes, 'docx', signal);
	signal.throwIfAborted();

	const preview = document.implementation.createHTMLDocument();
	const content = preview.body;
	const styles = preview.createElement('div');
	await renderAsync(bytes, content, styles, {
		breakPages: true,
		ignoreLastRenderedPageBreak: false,
		ignoreFonts: true,
		renderAltChunks: false,
		useBase64URL: true,
	});
	signal.throwIfAborted();

	for (const element of content.querySelectorAll(
		'script, iframe, object, embed, base, link, meta, form, foreignObject',
	))
		element.remove();
	for (const element of content.querySelectorAll('[href], [src], [srcset], [xlink\\:href]')) {
		for (const name of ['href', 'src', 'srcset', 'xlink:href']) {
			const value = element.getAttribute(name);
			const image =
				(element.localName === 'img' && name === 'src') ||
				(element.localName === 'image' && (name === 'href' || name === 'xlink:href'));
			if (value !== null && (!image || !embeddedImage.test(value))) element.removeAttribute(name);
		}
	}
	let pageWidth = 0;
	for (const page of content.querySelectorAll<HTMLElement>('section.docx')) {
		const width = page.style.width;
		if (!width) page.style.width = '816px';
		const pixels = Number.parseFloat(page.style.width) * (width.endsWith('pt') ? 4 / 3 : 1);
		if (Number.isFinite(pixels)) pageWidth = Math.max(pageWidth, pixels);
	}
	const stylesheet = Array.from(styles.querySelectorAll('style'), (style) => style.textContent ?? '').join('\n');

	// The iframe isolates generated CSS and blocks scripts and external resources.
	const html = `<!doctype html><html class="preview-scrollport" tabindex="0"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<style>${stylesheet.replace(/<\/style/giu, '\\3c /style')}
${scrollportStyle}
html { min-height: 100%; background: transparent; }
body { margin: 0; }
.docx-wrapper { min-width: max-content; box-sizing: border-box; background: transparent; padding: ${pageMargin}px; gap: ${pageMargin}px; }
.docx-wrapper > section.docx { min-inline-size: min-content; margin: 0; overflow: visible; background: white; box-shadow: 0 2px 10px #0003; }
mark[data-docx-match] { background: #ffe68a; color: #201800; border-radius: 2px; }
mark[data-docx-match][data-active] { background: #ffb448; color: #201800; outline: 2px solid #8d4200; }
@media (max-width: 520px) { .docx-wrapper { padding: 8px; gap: 8px; } }
</style>${content.innerHTML}</html>`;
	// Include the paper gutter and room for a desktop vertical scrollbar.
	return { html, fitWidth: pageWidth + 2 * pageMargin + 20 };
}
