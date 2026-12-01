import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdown } from '../src/browser/preview-markdown.js';

test('remote Markdown links stay in the source filesystem while external links use the browser', () => {
	const result = renderMarkdown(
		'[chapter](../notes/a%20b.md#intro) [root](/x.md) [Web](https://example.org) [Up](#top)',
		'/docs/readme.md',
	);
	assert.match(result, /<button type="button" data-remote-path="\/notes\/a b\.md">chapter<\/button>/);
	assert.match(result, /data-remote-path="\/x\.md"/);
	assert.match(result, /href="https:\/\/example.org" target="_blank" rel="noopener noreferrer"/);
	assert.match(result, /<a href="#top">Up<\/a>/);
});

test('unresolvable remote paths remain readable without opening the host in another tab', () => {
	const result = renderMarkdown('[bad](broken%FF.md) [nul](%00.md) [query](?query) [valid](x.md)', '/notes.md');
	assert.match(result, /<span>bad<\/span> <span>nul<\/span> <span>query<\/span>/);
	assert.match(result, /data-remote-path="\/x\.md">valid<\/button>/);
	assert.doesNotMatch(result, /href=/u);
});
