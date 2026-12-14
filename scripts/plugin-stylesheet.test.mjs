import assert from 'node:assert/strict';
import test from 'node:test';
import { attachPluginStylesheet } from '../shared/browser/styles/plugin-stylesheet.mjs';

test('each instance owns its stylesheet and a failed registration leaves the page unchanged', (t) => {
	const links = new Set();
	const original = globalThis.document;
	globalThis.document = {
		createElement(name) {
			assert.equal(name, 'link');
			return {
				remove() {
					links.delete(this);
				},
			};
		},

		head: {
			append(link) {
				links.add(link);
			},
		},
	};
	t.after(() => {
		if (original === undefined) delete globalThis.document;
		else globalThis.document = original;
	});
	const first = new AbortController();
	const second = new AbortController();
	const url = 'https://example.test/plugins/app/dist/browser/index.js?version=3';
	let removeFirst, removeSecond;
	attachPluginStylesheet(
		{
			signal: first.signal,

			onDispose(cleanup) {
				removeFirst = cleanup;
			},
		},
		url,
	);
	attachPluginStylesheet(
		{
			signal: second.signal,

			onDispose(cleanup) {
				removeSecond = cleanup;
			},
		},
		url,
	);
	assert.equal(links.size, 2);
	const [old, current] = links;
	assert.equal(old.rel, 'stylesheet');
	assert.equal(current.href, 'https://example.test/plugins/app/dist/browser/index.css');
	first.abort();
	removeFirst();
	assert.deepEqual([...links], [current]);
	assert.throws(() => attachPluginStylesheet({ signal: first.signal, onDispose: assert.fail }, url), {
		name: 'AbortError',
	});
	const failure = new Error('registration failed');
	assert.throws(
		() =>
			attachPluginStylesheet(
				{
					signal: second.signal,

					onDispose() {
						throw failure;
					},
				},
				url,
			),
		failure,
	);
	assert.equal(links.size, 1);
	second.abort();
	removeSecond();
	assert.equal(links.size, 0);
});
