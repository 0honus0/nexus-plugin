import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createI18n } from 'vue-i18n';
import { createRenderer, h, nextTick, ref, shallowRef, ssrContextKey } from 'vue';

test('each editor owns one draft and one completion even across late catalog reads', async (t) => {
	const server = await createServer({
		root: resolve(import.meta.dirname, '..'),
		configFile: false,
		resolve: { tsconfigPaths: true },
		plugins: [vue()],
		server: { middlewareMode: true, watch: null, hmr: false },
		optimizeDeps: { noDiscovery: true },
	});
	t.after(() => server.close());
	const { ConnectionsClient } = await server.ssrLoadModule('/src/browser/connections-client-api.ts');
	const { PluginHttpError } = await server.ssrLoadModule('nexus-terminal/browser');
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
		createdAt: 10,
		updatedAt: 20,
	};
	let persisted = record;
	let dependent;
	let writes = 0;
	let refuseSave = false;
	let dropReceipt = false;
	const original = { id: crypto.randomUUID(), name: 'same', username: 'user', type: 'password' };
	const chosen = { ...original, id: crypto.randomUUID() };
	const credentials = {
		credentialLabels: (items) => new Map(items.map((item) => [item.id, item.name + ' · ' + item.id.slice(-8)])),

		usePrivateKeyUpload: () => ({
			readingKey: ref(false),

			upload: async () => {},
		}),

		inlineCredentialInput: (type, draft, name) => ({
			type,
			name: draft.name || name,
			username: draft.username.trim(),
			password: draft.password,
		}),

		items: shallowRef([original]),
		loaded: ref(true),

		async refresh() {},

		async create() {
			assert.fail('the editor must never persist a separate credential');
		},
	};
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
						return { revision: 1, connections: dependent ? [persisted, dependent] : [persisted], tags: [] };
					}
					assert.equal(path, '/connections/' + record.id);
					assert.equal(request.method, 'PUT');
					const { connection, inlineCredential, expectedUpdatedAt } = JSON.parse(request.body);
					if (refuseSave) throw new PluginHttpError(409, 'CONNECTIONS_JUMP_IN_USE');
					if (expectedUpdatedAt !== persisted.updatedAt)
						throw new PluginHttpError(409, 'CONNECTIONS_EDIT_CHANGED');
					if (inlineCredential) {
						assert.equal(connection.credentialId, null);
						assert.equal(inlineCredential.password, 'test-fixture');
						const created = {
							id: crypto.randomUUID(),
							name: inlineCredential.name,
							type: inlineCredential.type,
							username: inlineCredential.username,
						};
						credentials.items.value = [...credentials.items.value, created];
						connection.credentialId = created.id;
						writes++;
					}
					persisted = { ...record, ...connection, updatedAt: persisted.updatedAt + 1 };
					if (dropReceipt) throw new TypeError('network failure');
					return persisted;
				},
			},
		},
	});
	client.ui.value = { getUiCombobox: () => ({ name: 'UiCombobox' }) };
	const { activate } = await import('../../utils/src/browser/index.ts');
	await activate({
		provide(name, service) {
			if (name === 'network') client.network.value = service;
		},

		self: { readiness: { set() {} } },
	});
	const renderer = createRenderer({
		createComment: () => ({}),

		insert() {},

		remove() {},

		parentNode: () => ({}),

		nextSibling: () => null,
	});

	function mount(fresh = false) {
		const owner = new AbortController();
		const view = new AbortController();
		const results = [];
		const ready = Promise.withResolvers();
		const app = renderer.createApp({
			setup() {
				const render = client.service.editor.setup(
					{ connectionId: record.id, view, signal: owner.signal },
					{
						emit(event, item) {
							assert.equal(event, 'finish');
							results.push(item);
							// A failed or timed-out import can finish before setup.
							// Settle the fixture so the awaiting assertion can fail.
							ready.resolve(undefined);
						},
					},
				);
				return () => {
					const node = render();
					if (!node) return null;
					return h({
						setup() {
							const editor = node.type.setup(
								fresh ? { ...node.props, connection: undefined } : node.props,
								{
									expose() {},

									emit(event, item) {
										if (event === 'saved') node.props.onSaved(item);
										else node.props.onClose();
									},
								},
							);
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
	credentials.items.value = [chosen, original];
	for (const options of [first.editor.credentialOptions, first.editor.proxyCredentials]) {
		for (const { id } of [original, chosen])
			assert.ok(options.value.find((option) => option.value === id).label.includes(id.slice(-8)));
	}
	assert.ok(!first.editor.credentialOptions.value.some((option) => option.value === 'create'));
	assert.equal(first.editor.credentialId.value, original.id);
	first.editor.route.value = {
		kind: 'proxy',
		protocol: 'socks5',
		host: 'proxy.local',
		port: 1080,
		credentialId: null,
	};
	first.editor.selectCredential('proxy', 'create');
	first.editor.finishCreation(chosen);
	assert.equal(first.editor.route.value.credentialId, chosen.id);
	assert.equal(first.editor.credentialId.value, original.id);

	second.editor.selectCredential('target', chosen.id);
	second.editor.draft.value.notes = 'latest';
	const jumps = [crypto.randomUUID(), crypto.randomUUID()];
	second.editor.route.value = { kind: 'jump', connectionIds: jumps };
	await second.editor.save();
	assert.equal(c.results.length, 1);
	assert.equal(persisted.notes, 'latest');
	assert.equal(persisted.credentialId, chosen.id);
	assert.deepEqual(persisted.route.connectionIds, jumps);
	assert.deepEqual(c.results[0], client.service.catalog.value.connections[0]);
	assert.equal(c.results[0].credentialTarget, record.id);
	for (const key of ['notes', 'credentialId', 'route', 'createdAt', 'username', 'domain'])
		assert.equal(Object.hasOwn(c.results[0], key), false);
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

	await t.test('jump conflicts leave no new credential and stale edits cannot unlink a peer save', async () => {
		// A connection that acquired a dependent after the editor was opened is no
		// longer eligible for a proxy route. Check before writing the inline secret.
		const stale = (await mount().ready).editor;
		const draft = (await mount().ready).editor;
		draft.chosenMode.value = 'create';
		draft.inlineCredential.value.username = 'inline';
		draft.inlineCredential.value.password = 'test-fixture';
		draft.route.value = { kind: 'proxy', protocol: 'socks5', host: 'proxy.local', port: 1080 };
		dependent = { id: crypto.randomUUID(), route: { kind: 'jump', connectionIds: [record.id] } };
		refuseSave = true;
		await draft.save();
		assert.equal(writes, 0);
		assert.equal(reports.at(-1), 'CONNECTIONS_JUMP_IN_USE');

		// A conflict after preflight leaves the credentials unchanged and the
		// draft intact for an explicit retry.
		dependent = undefined;
		await draft.save();
		assert.equal(writes, 0);
		assert.equal(reports.at(-1), 'CONNECTIONS_JUMP_IN_USE');
		assert.equal(draft.inlineCredential.value.password, 'test-fixture');
		refuseSave = false;
		await draft.save();
		assert.equal(writes, 1);
		assert.equal(persisted.credentialId, credentials.items.value.at(-1).id);

		// A stale ordinary editor cannot detach the credential saved by a peer.
		stale.draft.value.notes = 'notes from another window';
		await stale.save();
		assert.equal(reports.at(-1), 'CONNECTIONS_EDIT_CHANGED');
		assert.equal(stale.draft.value.notes, 'notes from another window');
		assert.equal(persisted.credentialId, credentials.items.value.at(-1).id);
		assert.equal(writes, 1);
	});

	await t.test('a lost combined receipt cannot create a duplicate on another save', async () => {
		// The combined save committed, but the PUT receipt was lost.
		// Repeated Save must not write another credential or unlink the first.
		const lost = (await mount().ready).editor;
		lost.chosenMode.value = 'create';
		lost.inlineCredential.value.username = 'unconfirmed';
		lost.inlineCredential.value.password = 'test-fixture';
		dropReceipt = true;
		await lost.save();
		assert.equal(writes, 2);
		assert.equal(reports.at(-1), 'CONNECTIONS_INLINE_CREDENTIAL_UNCERTAIN');
		assert.equal(lost.inlineCredential.value.password, '');
		await lost.save();
		assert.equal(lost.requiresReview.value, true);
		assert.equal(lost.creatingFor.value, undefined);
		assert.equal(writes, 2);
		assert.equal(persisted.credentialId, credentials.items.value.at(-1).id);
	});

	await t.test('a changed credential type does not silently unlink an RDP or VNC draft', async () => {
		// A separate credentials window may change an unbound password to a
		// key while this desktop draft is open. Only explicit None may unlink it.
		for (const type of ['rdp', 'vnc']) {
			const { editor: desktop } = await mount(true).ready;
			desktop.draft.value.type = type;
			desktop.draft.value.host = 'desktop.test';
			desktop.credentialId.value = original.id;
			credentials.items.value = [{ ...original, type: 'privateKey' }];
			assert.equal(desktop.prepare(), undefined);
			assert.equal(reports.at(-1), 'CREDENTIALS_KEY_TYPE_UNSUPPORTED');
			desktop.credentialId.value = 'none';
			assert.equal(desktop.prepare().connection.credentialId, null);
			credentials.items.value = [original];
		}
	});

	await t.test('a pasted login waits for the catalog and ambiguous names require selection', async () => {
		// A paste before the first catalog response must not save an empty
		// association. Once loaded, ambiguity must still require a real choice.
		credentials.loaded.value = false;
		const { editor: pending } = await mount(true).ready;
		pending.applyQuickAddress('user@target.test');
		assert.equal(pending.prepare(), undefined);
		assert.equal(reports.at(-1), 'CREDENTIALS_CATALOG_UNAVAILABLE');
		credentials.items.value = [original, chosen];
		credentials.loaded.value = true;
		assert.equal(pending.prepare(), undefined);
		assert.equal(pending.credentialOpen.value, true);
		pending.selectCredential('target', chosen.id);
		assert.equal(pending.prepare().connection.credentialId, chosen.id);
		pending.credentialId.value = 'none';
		credentials.loaded.value = false;
		assert.equal(pending.prepare().connection.credentialId, null);
	});

	await t.test('unlinked quick addresses preserve the login without overriding a credential', async () => {
		// Quick addresses set the login on unlinked SSH/RDP profiles, including
		// edits which previously carried a different (unrelated) login.
		credentials.loaded.value = true;
		for (const fresh of [true, false]) {
			const { editor: address } = await mount(fresh).ready;
			if (!fresh) address.draft.value.username = 'previous';
			address.credentialId.value = 'none';
			address.draft.value.host = 'fresh@127.0.0.1:2331';
			address.onHostBlur();
			const { connection } = address.prepare();
			assert.equal(connection.host, '127.0.0.1');
			assert.equal(connection.port, 2331);
			assert.equal(connection.username, 'fresh');
			assert.equal(connection.credentialId, null);
			address.credentialId.value = original.id;
			assert.equal(address.prepare().connection.username, '');
			assert.equal(address.prepare().connection.credentialId, original.id);
			address.credentialId.value = 'none';
			address.draft.value.host = 'replacement.test';
			assert.equal(address.prepare().connection.username, fresh ? '' : 'previous');
			address.draft.value.type = 'rdp';
			address.applyQuickAddress('rdp-user@desktop.test:3390');
			assert.equal(address.prepare().connection.username, 'rdp-user');
			address.draft.value.type = 'vnc';
			await nextTick();
			address.applyQuickAddress('ignored@vnc.test');
			assert.equal(address.prepare().connection.username, '');
		}
		const { editor: unsupported } = await mount(true).ready;
		unsupported.credentialId.value = 'none';
		unsupported.draft.value.host = 'ssh://user:extra@target.test';
		assert.equal(unsupported.prepare(), undefined);
		assert.equal(reports.at(-1), 'CONNECTIONS_HOST_INVALID');
	});

	await t.test('confirmed global tag removals advance only an otherwise identical saved snapshot', async () => {
		dropReceipt = false;
		credentials.loaded.value = true;

		async function setupTags() {
			persisted = { ...record, tags: ['Alpha', 'Beta'], updatedAt: persisted.updatedAt + 1 };
			await client.refresh();
			const { editor } = await mount().ready;
			editor.draft.value.notes = 'local unsaved notes';
			editor.draft.value.tags.push('new draft tag');
			return editor;
		}

		async function remove(editor, tag, changes = {}) {
			persisted = {
				...persisted,
				updatedAt: persisted.updatedAt + 1,
				tags: persisted.tags.filter((name) => name !== tag),
				...changes,
			};
			editor.draft.value.tags = editor.draft.value.tags.filter((name) => name !== tag);
			await client.refresh();
			editor.onTagRemoved(tag);
		}

		const draft = await setupTags();
		await remove(draft, 'Alpha');
		await remove(draft, 'Beta');
		await draft.save();
		assert.equal(reports.at(-1), 'CONNECTION_SAVED');
		assert.deepEqual(persisted.tags, ['new draft tag']);
		assert.equal(persisted.notes, 'local unsaved notes');

		for (const changes of [
			{ notes: 'peer notes' },
			{ host: 'replacement.test' },
			{ credentialId: original.id },
			{ tags: ['Beta', 'another'] },
			{ route: { kind: 'jump', connectionIds: [crypto.randomUUID()] } },
		]) {
			const stale = await setupTags();
			await remove(stale, 'Alpha', changes);
			const before = persisted;
			await stale.save();
			assert.equal(reports.at(-1), 'CONNECTIONS_EDIT_CHANGED');
			assert.equal(persisted, before);
			assert.equal(stale.draft.value.notes, 'local unsaved notes');
		}

		// No acknowledgement plus fresh snapshot means no version advancement.
		const unconfirmed = await setupTags();
		persisted = { ...persisted, tags: ['Beta'], updatedAt: persisted.updatedAt + 1 };
		unconfirmed.onTagRemoved('Alpha');
		await unconfirmed.save();
		assert.equal(reports.at(-1), 'CONNECTIONS_EDIT_CHANGED');
	});
});
