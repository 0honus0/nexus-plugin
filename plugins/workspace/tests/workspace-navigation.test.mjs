import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, ref } from 'vue';
import { PluginHttpError } from 'nexus-terminal/browser';
import { useWorkspaceSessions } from '../src/browser/use-workspace-sessions.ts';

function setup(t, connections = [], credentials = [], report = assert.fail) {
	const scope = effectScope();
	t.after(() => scope.stop());
	const view = new AbortController();
	const catalog = ref({ connections });
	const json = t.mock.fn(async () => ({
		result: { state: 'created', session: { id: 'new', name: 'new', state: 'attached', terminal: 'running' } },
	}));
	let handlers;
	const ctx = {
		signal: new AbortController().signal,

		use(_names, run) {
			run({
				onDispose() {},

				signal: view.signal,
				plugin: {
					connections: { catalog, loaded: ref(true) },
					credentials: { items: ref(credentials), loaded: ref(true) },
				},
			});
			return () => {};
		},

		app: {
			lifecycle: { state: ref({ foreground: true }) },
			state: {
				subscribe(_topic, _schema, listeners) {
					handlers = listeners;
					return () => {};
				},
			},
			http: { json },
			log: { report },
		},
	};
	const source = scope.run(() =>
		useWorkspaceSessions({
			ctx,
			view: {
				signal: view.signal,

				onBeforeClose: () => () => {},
			},
		}),
	);
	return { source, handlers, catalog, json, view };
}

test('duplicate numbering survives release and suspension follows the most recent live terminal', async (t) => {
	const { source, handlers } = setup(t);
	const tabs = ['a', 'b', 'c', 'd'].map((id) => ({ id, name: 'same', state: 'attached', terminal: 'running' }));
	for (const tab of tabs) source.add(tab);
	for (const id of ['a', 'c', 'b']) source.active.value = id;
	await source.close('b');
	assert.equal(source.active.value, 'c');
	assert.deepEqual(source.tabLabels.value, ['same · 1', 'same · 3', 'same · 4']);
	handlers.updated({ items: [tabs[0], { ...tabs[2], state: 'suspended' }, tabs[3]] });
	assert.equal(source.active.value, 'a');
	handlers.updated({ items: [tabs[3]] });
	assert.deepEqual(source.tabLabels.value, ['same · 4']);
	source.active.value = 'home';
	source.selectRecent();
	assert.equal(source.active.value, 'd');
});

test('a closed terminal does not take priority over the next available session', async (t) => {
	const { source } = setup(t);
	source.add({ id: 'a', name: 'ssh', terminal: 'running', state: 'attached' });
	source.add({ id: 'b', name: 'ssh', terminal: 'closed', state: 'attached' });
	source.add({ id: 'c', name: 'ssh', terminal: 'running', state: 'attached' });
	await source.close('c');
	assert.equal(source.active.value, 'a');
});

test('editing a missing jump credential retries only the target, once after a save', (t) => {
	const base = { type: 'ssh', tags: [] };
	const { source, catalog, json } = setup(
		t,
		[
			{ ...base, id: 'jump', credentialTarget: 'jump' },
			{ ...base, id: 'target', credentialTarget: 'jump' },
		],
		[{ id: 'cred', type: 'password' }],
	);
	source.start('target');
	assert.equal(source.editing.value.id, 'jump');
	source.finishEditor();
	assert.equal(source.editing.value, undefined);
	assert.equal(json.mock.callCount(), 0);
	source.start('target');
	const saved = { ...base, id: 'jump', credentialTarget: null };
	catalog.value.connections[1].credentialTarget = null;
	catalog.value.connections[0] = saved;
	source.finishEditor(saved);
	source.finishEditor(saved);
	assert.equal(json.mock.callCount(), 1);
	assert.equal(JSON.parse(json.mock.calls[0].arguments[2].body).connectionId, 'target');
});

test('proxy with an invalid credential edits the target and disposal cancels the request', (t) => {
	const profile = {
		type: 'ssh',
		id: 'target',
		credentialTarget: 'target',
		tags: [],
	};
	const { source, json, view } = setup(t, [profile], [{ id: 'cred', type: 'privateKey' }]);
	source.start('target');
	assert.equal(source.editing.value.id, 'target');
	const pending = source.editing.value.signal;
	view.abort();
	assert.equal(pending.aborted, true);
	source.finishEditor(profile);
	assert.equal(json.mock.callCount(), 0);
});

test('wide docks require enough space for both the terminal and side panes', async () => {
	const { resolveLayoutProfile } = await import('../src/browser/layout-profile.ts');
	for (const width of [320, 390, 639, 640, 699]) assert.equal(resolveLayoutProfile(width, 800), 'compact');
	assert.equal(resolveLayoutProfile(700, 800), 'wide');
	assert.equal(resolveLayoutProfile(844, 390), 'compact');
	assert.equal(resolveLayoutProfile(1280, 800), 'wide');
});

test('an archived session without its authenticated endpoint is never rebound by connection ID', async () => {
	const { SessionSchema } = await import('../src/shared/workspace-types.ts');
	const item = {
		id: '80b909a6-ec8a-4f6d-af07-a6c29f156b10',
		connectionId: '528d8b3f-5e61-4c4a-939a-ea7241085195',
		name: 'Alpha',
		createdAt: 1,
		state: 'suspended',
		markedForSuspend: true,
		terminal: 'running',
	};
	assert.equal(SessionSchema.safeParse(item).success, false);
	const endpoint = { host: 'alpha', port: 22, fingerprint: 'SHA256:' + 'a'.repeat(43), binding: 'c'.repeat(64) };
	assert.equal(SessionSchema.safeParse({ ...item, endpoint }).success, true);
	assert.equal(SessionSchema.safeParse({ ...item, endpoint: { ...endpoint, binding: '' } }).success, false);
});

test('a file panel opens its owner only on first reveal and survives reactivation', async (t) => {
	const { createServer } = await import('vite');
	const { default: vue } = await import('@vitejs/plugin-vue');
	const { resolve } = await import('node:path');
	const { createRenderer, h, shallowRef, ssrContextKey, nextTick, reactive } = await import('vue');
	const server = await createServer({
		root: resolve(import.meta.dirname, '..'),
		configFile: false,
		plugins: [vue()],
		server: { middlewareMode: true, watch: null, hmr: false, ws: false },
		optimizeDeps: { noDiscovery: true },
	});
	t.after(() => server.close());
	const { default: Pane } = await server.ssrLoadModule('/src/browser/WorkspaceFilePane.vue');
	const { workspaceFileWindowKey } = await server.ssrLoadModule('/src/browser/workspace-file-window.ts');
	const { panePresentationKey } = await server.ssrLoadModule('/src/browser/presentation/pane-presentation.ts');
	// Mount the real pane with its declared props and model, omitting only the SSR template.
	Pane.render = () => null;
	const owner = shallowRef({ openSession: t.mock.fn((_id, target) => target.endpoint.binding) });
	const props = reactive({
		ctx: { signal: new AbortController().signal },
		active: false,
		sheet: false,
		editing: false,
		terminalAvailable: false,
		session: {
			id: 'tab',
			connectionId: 'ssh',
			endpoint: { host: 'original', port: 22, fingerprint: 'pinned', binding: 'bound' },
		},
	});
	const app = createRenderer({
		createComment: () => ({}),

		parentNode: () => ({}),

		nextSibling: () => null,

		insert() {},

		remove() {},
	}).createApp({
		render: () => h(Pane, props),
	});
	app.provide(ssrContextKey, {});
	app.provide(workspaceFileWindowKey, owner);
	app.provide(panePresentationKey, {});
	app.mount({});
	t.after(() => app.unmount());
	props.active = true;
	props.active = false;
	await nextTick();
	assert.equal(owner.value.openSession.mock.callCount(), 0);
	props.active = true;
	await nextTick();
	assert.deepEqual(owner.value.openSession.mock.calls[0].arguments, [
		'tab',
		{ connectionId: 'ssh', endpoint: props.session.endpoint },
	]);
	props.active = false;
	await nextTick();
	props.active = true;
	await nextTick();
	assert.equal(owner.value.openSession.mock.callCount(), 1);
	props.active = false;
	owner.value = { openSession: t.mock.fn((_id, target) => target.endpoint.binding) };
	await nextTick();
	assert.equal(owner.value.openSession.mock.callCount(), 0);
	props.active = true;
	await nextTick();
	assert.equal(owner.value.openSession.mock.callCount(), 1);
});

test('a competing resume cannot release or mark the other window’s attachment from a session broadcast', async (t) => {
	for (const markedForSuspend of [true, false]) {
		const { source, handlers, json } = setup(t);
		const session = {
			id: 'same',
			name: 'fixture',
			state: 'suspended',
			terminal: 'running',
			markedForSuspend: true,
			attachmentId: crypto.randomUUID(),
		};
		source.add(session);
		handlers.updated({
			items: [{ ...session, state: 'attached', markedForSuspend, attachmentId: crypto.randomUUID() }],
		});
		await source.toggleSuspend(session.id);
		await source.close(session.id);
		assert.equal(source.tabs.value.length, 0);
		assert.equal(json.mock.callCount(), 0);
	}
});

test('only a local terminal snapshot changes the attachment sent on close, including after reconnect', async (t) => {
	const { source, handlers, json } = setup(t);
	const session = {
		id: 'same',
		name: 'fixture',
		state: 'suspended',
		terminal: 'running',
		markedForSuspend: true,
		attachmentId: crypto.randomUUID(),
	};
	source.add(session);
	source.confirmAttachment(session.id, crypto.randomUUID());
	const current = crypto.randomUUID();
	source.confirmAttachment(session.id, current);
	handlers.updated({ items: [{ ...session, state: 'attached', attachmentId: crypto.randomUUID() }] });
	await source.close(session.id);
	assert.equal(json.mock.callCount(), 1);
	assert.equal(JSON.parse(json.mock.calls[0].arguments[2].body).attachmentId, current);
	source.add(session);
	await source.close(session.id);
	assert.equal(json.mock.callCount(), 1);
});

test('only a confirmed handoff can retire the stale tab when releasing it returns busy', async (t) => {
	for (const scenario of ['handoff', 'same', 'reacquired', 'unrelated', 'offline']) {
		const report = t.mock.fn();
		const { source, handlers, json } = setup(t, [], [], report);
		const session = {
			id: 'same',
			name: 'fixture',
			state: 'attached',
			terminal: 'running',
			markedForSuspend: true,
			attachmentId: crypto.randomUUID(),
		};
		const next = scenario === 'same' ? session.attachmentId : crypto.randomUUID();
		source.add(session);
		source.confirmAttachment(session.id, session.attachmentId);
		handlers.updated({ items: [{ ...session, attachmentId: next }] });
		json.mock.mockImplementation(async () => {
			if (scenario === 'reacquired') source.confirmAttachment(session.id, next);
			if (scenario === 'unrelated') throw new PluginHttpError(409, 'WORKSPACE_RECONNECT_TARGET_CHANGED');
			if (scenario === 'offline') throw new TypeError('offline');
			throw new PluginHttpError(409, 'WORKSPACE_SESSION_BUSY');
		});
		await source.close(session.id);
		assert.equal(json.mock.callCount(), 1);
		assert.equal(JSON.parse(json.mock.calls[0].arguments[2].body).attachmentId, session.attachmentId);
		assert.equal(source.tabs.value.length, scenario === 'handoff' ? 0 : 1, scenario);
		assert.equal(report.mock.callCount(), scenario === 'handoff' ? 0 : 1, scenario);
	}
});

test('a failed dial uses only the workspace repair signal and the current connection projection', async (t) => {
	const report = t.mock.fn();
	const profile = { type: 'ssh', id: 'target', updatedAt: 1, tags: [], credentialTarget: null };
	const { source, catalog, json } = setup(t, [profile, { ...profile, id: 'jump' }], [], report);
	json.mock.mockImplementationOnce(async () => {
		throw new PluginHttpError(409, 'CONNECTIONS_CREDENTIAL_REQUIRED');
	});
	source.start('target');
	await Promise.resolve();
	assert.equal(source.editing.value, undefined);
	assert.equal(report.mock.callCount(), 1);
	json.mock.mockImplementationOnce(async () => {
		throw new PluginHttpError(409, 'WORKSPACE_CREDENTIAL_REQUIRED');
	});
	source.start('target');
	catalog.value.connections[0].credentialTarget = 'jump';
	await Promise.resolve();
	assert.equal(source.editing.value.id, 'jump');
	assert.equal(source.editing.value.target, 'target');
});
