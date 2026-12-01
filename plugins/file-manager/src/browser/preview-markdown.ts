import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt({ html: false, linkify: true });

function documentPath(current: string, href: string): string | undefined {
	if (!href || /^[#?]|^\/\/|^[a-z][a-z\d+.-]*:/i.test(href)) return;
	const filename = href.split(/[?#]/u, 1)[0];
	if (!filename) return;
	try {
		const parts = filename.startsWith('/') ? [] : current.split('/').filter(Boolean).slice(0, -1);
		for (const part of decodeURIComponent(filename).split('/')) {
			if (!part || part === '.') continue;
			if (part === '..') parts.pop();
			else parts.push(part);
		}
		const path = '/' + parts.join('/');
		if (!path.includes('\u0000')) return path;
	} catch {
		// A malformed percent escape cannot identify a remote path.
	}
}

markdown.core.ruler.after('inline', 'remote-file-links', (state) => {
	for (const block of state.tokens) {
		let replacement: 'button' | 'span' | undefined;
		for (const token of block.children ?? []) {
			if (token.type === 'link_open') {
				const href = String(token.attrGet('href') ?? '');
				const path = typeof state.env.path === 'string' ? documentPath(state.env.path, href) : undefined;
				if (path !== undefined) {
					token.tag = replacement = 'button';
					token.attrs = [
						['type', 'button'],
						['data-remote-path', path],
					];
				} else if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) {
					token.attrSet('target', '_blank');
					token.attrSet('rel', 'noopener noreferrer');
				} else if (!href.startsWith('#')) {
					// Invalid remote paths must not navigate relative to the Nexus page.
					token.tag = replacement = 'span';
					token.attrs = null;
				}
			} else if (token.type === 'link_close' && replacement) {
				token.tag = replacement;
				replacement = undefined;
			}
		}
	}
});

markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);

export function renderMarkdown(source: string, path: string) {
	return markdown.render(source, { path });
}
