import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createRenderer, nextTick, shallowReactive, ssrContextKey } from 'vue';

test('session searches keep their own result, query and visibility until explicitly closed', async (t) => {
	const server = await createServer({
		root: resolve(import.meta.dirname, '..'),
		configFile: false,
		plugins: [vue()],
		server: { middlewareMode: true, watch: null, hmr: false },
		optimizeDeps: { noDiscovery: true },
	});
	t.after(() => server.close());
	const { default: TerminalSearch } = await server.ssrLoadModule('/src/browser/terminal/TerminalSearch.vue');
	const renderer = createRenderer({
		createComment: () => ({}),

		insert() {},

		remove() {},
	});
	const sessions = [];
	const app = renderer.createApp({
		setup() {
			for (const active of [true, false]) {
				let update;
				const addon = {
					onDidChangeResults(handler) {
						update = handler;
						return { dispose() {} };
					},

					findNext(query) {
						update({ resultIndex: 0, resultCount: query.length });
						return true;
					},

					clearDecorations: t.mock.fn(),
				};
				const props = shallowReactive({ addon, active, highlightLimit: 1000, i18n: { n: String } });
				const search = TerminalSearch.setup(props, {
					expose() {},

					emit() {},
				});
				search.panel.value = { hidden: true };
				sessions.push({ search, props });
			}
			return () => null;
		},
	});
	app.provide(ssrContextKey, {});
	app.mount({});
	t.after(() => app.unmount());
	const [first, second] = sessions;
	first.search.open();
	first.search.query.value = 'one';
	await nextTick();
	first.props.active = false;
	second.props.active = true;
	second.search.open();
	second.search.query.value = 'two!!!';
	await nextTick();
	second.props.active = false;
	first.props.active = true;
	await nextTick();
	assert.equal(first.search.visible.value, true);
	assert.equal(first.search.query.value, 'one');
	assert.equal(first.search.counter.value, '1 / 3');
	assert.equal(second.search.counter.value, '1 / 6');
	first.search.close();
	assert.equal(first.search.visible.value, false);
	assert.equal(first.search.query.value, '');
	assert.equal(first.props.addon.clearDecorations.mock.callCount(), 1);
	assert.equal(second.props.addon.clearDecorations.mock.callCount(), 0);
});
