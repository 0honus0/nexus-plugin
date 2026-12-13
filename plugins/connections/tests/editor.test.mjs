import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createI18n } from 'vue-i18n';
import { createRenderer, h, ref, shallowRef, ssrContextKey } from 'vue';

test('each editor owns one draft and one completion even across late catalog reads', async (t) => {
	const server = await createServer({
		root: resolve(import.meta.dirname, '..'),
		configFile: false,
		plugins: [vue()],
		server: { middlewareMode: true, watch: null, hmr: false },
		optimizeDeps: { noDiscovery: true },
	});
	t.after(() => server.close());
	const { ConnectionsClient } = await server.ssrLoadModule('/src/browser/connections-client-api.ts');
	const lifetime = new AbortController();
	const loaded = Promise.withResolvers();
	const reports = [];
	const record = {
		id: crypto.randomUUID(),
		name: 'profile',
		host: 'server.local',
		port: 22,
		type: 'ssh',
		credentialId: null,
		username: '',
		domain: '',
		notes: '',
		tags: ['saved'],
	};
	let persisted = record;
	const original = { id: crypto.randomUUID(), name: 'same', username: 'user', type: 'password' };
	const chosen = { ...original, id: crypto.randomUUID() };
	const credentials = { items: shallowRef([original]), loaded: ref(true) };
	const client = new ConnectionsClient({
		signal: lifetime.signal,

		use(_, bind) {
			bind({ signal: lifetime.signal, plugin: { credentials } });
		},

		app: {
			log: { report: (report) => reports.push(report.code) },
			state: { subscribe() {} },
			tasks: { run: (fn, { signal }) => fn(signal) },
			http: {
				async json(path, _schema, request) {
					if (path === '/catalog') {
						await loaded.promise;
						return { revision: 1, connections: [persisted], tags: [] };
					}
					assert.equal(path, '/connections/' + record.id);
					assert.equal(request.method, 'PUT');
					persisted = { ...record, ...JSON.parse(request.body).connection };
					return persisted;
				},
			},
		},
	});
	const renderer = createRenderer({
		createComment: () => ({}),

		insert() {},

		remove() {},

		parentNode: () => ({}),

		nextSibling: () => null,
	});

	function mount() {
		const owner = new AbortController();
		const view = new AbortController();
		const results = [];
		const ready = Promise.withResolvers();
		const app = renderer.createApp({
			setup() {
				const render = client.editor.setup(
					{ connectionId: record.id, view, signal: owner.signal },
					{
						emit(event, item) {
							assert.equal(event, 'finish');
							results.push(item);
						},
					},
				);
				return () => {
					const node = render();
					if (!node) return null;
					return h({
						setup() {
							const editor = node.type.setup(node.props, {
								expose() {},

								emit(event, item) {
									if (event === 'saved') node.props.onSaved(item);
									else node.props.onClose();
								},
							});
							ready.resolve({ editor, props: node.props });
							return () => null;
						},
					});
				};
			},
		});
		app.use(createI18n({ legacy: false, locale: 'en' }));
		app.provide(ssrContextKey, {});
		app.mount({});
		t.after(() => app.unmount());
		return { owner, view, ready: ready.promise, results };
	}

	const a = mount();
	const b = mount();
	const c = mount();
	a.view.abort();
	assert.deepEqual(a.results, [undefined]);
	loaded.resolve();
	const [first, second] = await Promise.all([b.ready, c.ready]);
	first.editor.draft.value.notes = 'untouched draft';
	first.editor.draft.value.tags.push('unsaved');
	first.editor.credentialId.value = original.id;
	first.editor.picker.value = 'target';
	credentials.items.value = [chosen, original];
	first.editor.finishPicker();
	assert.equal(first.editor.credentialId.value, original.id);
	first.editor.route.value = {
		kind: 'proxy',
		protocol: 'socks5',
		host: 'proxy.local',
		port: 1080,
		credentialId: null,
	};
	first.editor.picker.value = 'proxy';
	assert.deepEqual(first.editor.pickerTypes.value, ['password']);
	first.editor.finishPicker(chosen);
	assert.equal(first.editor.route.value.credentialId, chosen.id);
	assert.equal(first.editor.credentialId.value, original.id);

	second.editor.picker.value = 'target';
	second.editor.finishPicker(chosen);
	second.editor.draft.value.notes = 'latest';
	const jumps = [crypto.randomUUID(), crypto.randomUUID()];
	second.editor.route.value = { kind: 'jump', connectionIds: jumps };
	await second.editor.save();
	assert.equal(c.results.length, 1);
	assert.equal(c.results[0].notes, 'latest');
	assert.equal(c.results[0].credentialId, chosen.id);
	assert.deepEqual(c.results[0].route.connectionIds, jumps);
	assert.deepEqual(c.results[0].tags, ['saved']);
	assert.equal(client.catalog.value.connections[0].notes, 'latest');
	assert.equal(first.editor.draft.value.notes, 'untouched draft');
	assert.ok(second.props.signal.aborted);
	assert.equal(first.props.signal.aborted, false);
	b.owner.abort();
	first.props.onSaved(persisted);
	second.props.onClose();
	assert.deepEqual(a.results, [undefined]);
	assert.deepEqual(b.results, [undefined]);
	assert.equal(c.results.length, 1);
	const reopened = mount();
	const { editor, props } = await reopened.ready;
	assert.deepEqual(editor.route.value.connectionIds, jumps);
	props.onClose();
	props.onSaved(persisted);
	assert.deepEqual(reopened.results, [undefined]);
	assert.deepEqual(reports, ['CONNECTION_SAVED']);
});
