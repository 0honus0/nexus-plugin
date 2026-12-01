const maximumMatches = 4000;

const block = 'p, h1, h2, h3, h4, h5, h6, li, td, th, div, article, section, header, footer';

interface MatchPart {
	start: number;
	end: number;
	index: number;
}

export function clearDocxMatches(document: Document) {
	const parents = new Set<Node>();
	for (const mark of document.querySelectorAll('mark[data-docx-match]')) {
		if (mark.parentNode) parents.add(mark.parentNode);
		mark.replaceWith(...mark.childNodes);
	}
	for (const parent of parents) parent.normalize();
}

export async function highlightDocxMatches(document: Document, query: string, signal: AbortSignal) {
	const pattern = new RegExp(query.replace(/[.*+?^$()|[\]{}\\]/gu, '\\$&'), 'giu');
	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
		acceptNode: (node) =>
			node.parentElement?.closest('style, script, svg, [hidden]')
				? NodeFilter.FILTER_REJECT
				: NodeFilter.FILTER_ACCEPT,
	});
	const byNode = new Map<Text, MatchPart[]>();
	let group: { node: Text; start: number; end: number }[] = [];
	let body = '';
	let count = 0;
	let truncated = false;

	function collect() {
		let first = 0;
		for (const match of body.matchAll(pattern)) {
			if (count === maximumMatches) {
				truncated = true;
				break;
			}
			const start = match.index;
			const end = start + match[0].length;
			while (group[first] && group[first].end <= start) first++;
			for (let i = first; group[i] && group[i].start < end; i++) {
				const part = group[i];
				let parts = byNode.get(part.node);
				if (!parts) byNode.set(part.node, (parts = []));
				parts.push({
					start: Math.max(0, start - part.start),
					end: Math.min(end, part.end) - part.start,
					index: count,
				});
			}
			count++;
		}
		group = [];
		body = '';
	}

	let previousBlock: Element | null | undefined;
	let visited = 0;
	let text: Node | null;
	while ((text = walker.nextNode())) {
		if (++visited % 500 === 0) {
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			signal.throwIfAborted();
		}
		const content = text.nodeValue;
		if (!content) continue;
		const container = text.parentElement?.closest(block);
		if (previousBlock !== container) {
			collect();
			if (truncated) break;
			previousBlock = container;
		}
		group.push({ node: text as Text, start: body.length, end: body.length + content.length });
		body += content;
	}
	if (!truncated) collect();
	signal.throwIfAborted();

	const matches: HTMLElement[][] = Array.from({ length: count }, () => []);
	for (const [node, parts] of byNode) {
		for (const part of parts.reverse()) {
			node.splitText(part.end);
			const matched = node.splitText(part.start);
			const mark = document.createElement('mark');
			mark.dataset.docxMatch = '';
			matched.replaceWith(mark);
			mark.append(matched);
			matches[part.index].push(mark);
		}
	}
	return { matches, truncated };
}
