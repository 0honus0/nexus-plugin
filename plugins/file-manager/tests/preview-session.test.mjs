import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createRenderer, h, nextTick, onScopeDispose, reactive, shallowRef } from 'vue';
import { createI18n } from 'vue-i18n';
import { inputScaleService } from '../../ui/tests/input-scale-service.mjs';
import { useFileManagerServices } from '../src/browser/file-manager-services.ts';
import { useFileScale } from '../src/browser/files/file-scale.ts';
import { FileManagerWindow } from '../src/browser/file-manager-window.ts';
import { PreviewDocument } from '../src/browser/preview-document.ts';
import { previewFormat } from '../src/browser/preview-formats.ts';

const options = { expectedHash: 'a'.repeat(64), encoding: 'utf-8', bom: false, maxBytes: 16777216 };

function acknowledge(socket, attachmentId = randomUUID()) {
	socket.onMessage(undefined, { data: JSON.stringify({ type: 'attached', attachmentId }) });
	return attachmentId;
}

class Fixture {
	source = new AbortController();
	preview = new AbortController();
	lifecycle = { foreground: true, online: true };
	opened = 0;
	terminalRequests = [];
	origin = { host: 'alpha', port: 22, fingerprint: 'SHA256:' + 'a'.repeat(43), binding: 'c'.repeat(64) };
	close = Promise.withResolvers();
	save = Promise.withResolvers();
	sockets = new Map();
	documents = [];
	removed = [];
	live = [];
	focused = 0;
	active = shallowRef();
	services = shallowRef({ ui: inputScaleService, network: {} });
	connectionId = randomUUID();
	catalog = shallowRef({ connections: [{ id: this.connectionId, host: 'alpha', port: 22, updatedAt: 10 }] });
	requests = [];

	constructor(t) {
		const context = {
			signal: new AbortController().signal,
			app: {
				lifecycle: { state: { value: this.lifecycle } },
				ws: {
					connect: (url, options) => {
						this.sockets.set(url, options);
						return {
							close(code) {
								options.closed = code;
							},
						};
					},
				},
				http: {
					json: async (path, schema, options) => {
						if (options.method === 'DELETE') {
							this.removed.push(path);
							this.releasing?.resolve();
							return this.release?.promise;
						}
						if (path === 'terminal-sessions') {
							this.terminalRequests.push(JSON.parse(options.body));
						} else assert.equal(path, 'sessions');
						if (options.method === 'GET') return schema.parse({ items: await this.live });
						this.opened++;
						this.requests.push(JSON.parse(options.body));
						if (this.challenge) return schema.parse({ result: await this.challenge });
						const session = {
							connectionId: this.connectionId,
							id: randomUUID(),
							serverIdentity: 'a'.repeat(64),
							name: 'server',
						};
						return schema.parse({ result: { state: 'opened', session, origin: this.origin } });
					},

					request: (_path, options) => {
						this.request = options;
						return this.save.promise;
					},
				},
				log: { report: assert.fail },
			},
		};
		const view = {
			signal: this.source.signal,

			onBeforeClose: (guard) => {
				this.guard = guard;
				return () => {
					this.guard = undefined;
				};
			},

			requestClose: () => this.close.promise,
		};
		const preview = {
			signal: this.preview.signal,

			focus: () => {
				this.focused++;
			},
		};
		this.files = new FileManagerWindow(
			context,
			view,
			view.signal,
			{ deletionLoaded: shallowRef(true), favoritesLoaded: shallowRef(true) },
			(file) => {
				const tab = reactive(new PreviewDocument(file, previewFormat(file.name)));
				const remove = file.source.track(tab, preview, this.active);
				this.documents.push({ tab, remove });
				return true;
			},
			shallowRef({
				catalog: this.catalog,

				acceptHost: (_, host) => ({ hostKeyFingerprint: host.fingerprint }),
			}),
			{ track() {} },
			this.services,
		);
		t.after(() => this.files.dispose());
	}

	async open(id) {
		this.files.openFileSession(id, this.connectionId);
		const entry = this.files.get(id);
		await entry.opening;
		const session = entry.session.id;
		acknowledge(this.sockets.get('/file-session?sessionId=' + session));
		assert.equal(this.files.openFile(id, session, { name: 'note', path: '/note', size: 1 }, 'new'), true);
		return this.documents.at(-1).tab;
	}

	closeWindow() {
		let allowed = true;
		this.guard({
			preventDefault: () => {
				allowed = false;
			},
		});
		return allowed;
	}
}

test('bound views forward declared props and scale events without leaking consumer attributes', async (t) => {
	const { files, services } = new Fixture(t);
	const renderer = createRenderer({
		createComment: () => ({}),

		parentNode: () => ({}),

		nextSibling: () => null,

		insert() {},

		remove() {},
	});

	const mounted = new Map();
	const target = new EventTarget();

	// Keep Vue's prop and event handling, stopping at the lazy view before its DOM is mounted.
	function childProps(component, input) {
		let child;
		const probe = {
			setup() {
				mounted.set(component, useFileManagerServices());
				onScopeDispose(() => mounted.delete(component));
				if (component === files.panel) useFileScale(shallowRef(target), () => child.scale, child.onScale);
				return () => null;
			},
		};
		const app = renderer.createApp(
			{
				...component,

				setup(props, context) {
					const render = component.setup(props, context);
					return () => {
						child = render()?.props;
						return child ? h(probe) : null;
					};
				},
			},
			input,
		);
		app.use(createI18n({ legacy: false, locale: 'en' }));
		app.mount({});
		t.after(() => app.unmount());
		return child;
	}

	const terminalDirectory = { read: t.mock.fn(), change: t.mock.fn() };
	const onScale = t.mock.fn();
	const input = { ownerId: 'tab', active: true, sheet: true, scale: 1.25, terminalDirectory };
	const panel = childProps(files.panel, { ...input, onScale, class: 'consumer' });
	for (const [key, value] of Object.entries(input)) assert.equal(panel[key], value);
	assert.equal(panel.filesOnly, false);
	assert.equal(panel.class, undefined);
	panel.onScale(1.1);
	assert.deepEqual(
		onScale.mock.calls.map((call) => call.arguments),
		[[1.1]],
	);

	const center = childProps(files.transferCenter, { narrow: true, class: 'consumer' });
	assert.equal(center.narrow, true);
	assert.equal(center.class, undefined);
	assert.equal(mounted.get(files.panel), services.value);
	assert.equal(mounted.get(files.transferCenter), services.value);

	function touch(type, distance) {
		const touches = [
			{ clientX: 0, clientY: 0, target },
			{ clientX: distance, clientY: 0, target },
		];
		return target.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { touches }));
	}

	await nextTick();
	assert.equal(touch('touchstart', 10), false);
	assert.equal(touch('touchmove', 12), false);
	assert.deepEqual(onScale.mock.calls.at(-1).arguments, [1.5]);
	services.value = undefined;
	await nextTick();
	assert.equal(mounted.size, 0);
	assert.equal(touch('touchstart', 10), true);
	services.value = { ui: inputScaleService, network: {} };
	await nextTick();
	assert.equal(mounted.get(files.panel), services.value);
	assert.equal(mounted.get(files.transferCenter), services.value);
	assert.equal(touch('touchmove', 12), true);
	assert.equal(touch('touchstart', 10), false);
	assert.equal(touch('touchmove', 8), false);
	assert.deepEqual(onScale.mock.calls.at(-1).arguments, [1]);
});

test('a draft vetoes the owning tab and window, focuses its preview and leaves unrelated sessions alone', async (t) => {
	const f = new Fixture(t);
	const a = await f.open('a');
	const b = await f.open('b');
	a.text = { original: 'old', draft: 'new' };
	f.active.value = b.id;
	assert.equal(f.files.prepareClose('a', f.source.signal), false);
	assert.equal(f.active.value, a.id);
	assert.equal(f.focused, 1);
	assert.equal(f.closeWindow(), false);
	assert.equal(f.focused, 2);
	assert.equal(a.file.source.signal.aborted, false);
	assert.equal(b.file.source.readOnly, false);
	assert.equal(f.files.prepareClose('b', f.source.signal), true);
	await f.files.closeSession('b');
	assert.deepEqual(f.removed, ['sessions/' + b.file.sessionId]);
	assert.equal(b.file.source.readOnly, true);
	assert.equal(a.file.source.readOnly, false);
	f.documents[0].remove();
	assert.equal(f.files.prepareClose('a', f.source.signal), true);
});

test('source stays usable through a pending save and a failed save, then releases after a successful retry', async (t) => {
	const f = new Fixture(t);
	const tab = await f.open('a');
	tab.saving = true;
	const saving = tab.file.saveText(new Blob(['draft']), options, f.preview.signal);
	assert.equal(f.files.prepareClose('a', f.source.signal), false);
	assert.equal(f.closeWindow(), false);
	assert.equal(f.request.signal.aborted, false);
	f.save.reject(new Error('save failed'));
	await assert.rejects(saving, /save failed/);
	tab.saving = false;
	tab.text = { original: 'old', draft: 'draft' };
	assert.equal(f.closeWindow(), false);
	f.save = Promise.withResolvers();
	const retry = tab.file.saveText(new Blob(['draft']), options, f.preview.signal);
	f.save.resolve(Response.json({ hash: 'b'.repeat(64), encoding: 'utf-8', bom: false, size: 5 }));
	await retry;
	tab.text.original = tab.text.draft;
	assert.equal(f.closeWindow(), true);
	f.source.abort();
	f.close.resolve(true);
	await f.files.dispose();
	assert.equal(f.guard, undefined);
	assert.equal(tab.file.source.readOnly, true);
	await assert.rejects(tab.file.saveText(new Blob(), options, f.preview.signal), { name: 'AbortError' });
	assert.deepEqual(f.removed, ['sessions/' + tab.file.sessionId]);
});

test('clean previews pause during close and become editable again on a later veto', async (t) => {
	const f = new Fixture(t);
	const tab = await f.open('a');
	const attempt = new AbortController();
	assert.equal(f.files.prepareClose('a', attempt.signal), true);
	assert.equal(tab.file.source.readOnly, true);
	assert.equal(f.files.openFile('a', tab.file.sessionId, { name: 'other' }, 'new'), false);
	attempt.abort();
	assert.equal(tab.file.source.readOnly, false);
	assert.equal(f.closeWindow(), true);
	assert.equal(tab.file.source.readOnly, true);
	f.close.resolve(false);
	await f.close.promise;
	assert.equal(tab.file.source.readOnly, false);
	assert.deepEqual(f.removed, []);
});

test('closing a discarded preview does not veto the source during its exit animation', async (t) => {
	const f = new Fixture(t);
	const tab = await f.open('a');
	tab.text = { original: 'same', draft: 'same', originalLineEnding: '\n', lineEnding: '\r\n' };
	assert.equal(f.closeWindow(), false);
	f.preview.abort();
	assert.equal(f.closeWindow(), true);
});

test('two windows editing the same path protect their drafts independently', async (t) => {
	const f = new Fixture(t);
	const first = await f.open('a');
	const other = reactive(new PreviewDocument(first.file, first.format));
	const active = shallowRef();
	let focused = 0;
	const view = {
		signal: new AbortController().signal,

		focus: () => {
			focused++;
		},
	};
	const remove = first.file.source.track(other, view, active);
	first.text = { original: 'old', draft: 'first draft' };
	other.text = { original: 'old', draft: 'second draft' };
	assert.equal(f.closeWindow(), false);
	assert.equal(f.focused, 1);
	assert.equal(focused, 0);
	first.text.original = first.text.draft;
	assert.equal(f.closeWindow(), false);
	assert.equal(active.value, other.id);
	assert.equal(focused, 1);
	remove();
	assert.equal(f.closeWindow(), true);
});

test('revoking a source during a save keeps a late response from marking the draft as saved', async (t) => {
	const f = new Fixture(t);
	const tab = await f.open('a');
	const saving = tab.file.saveText(new Blob(['draft']), options, f.preview.signal);
	f.source.abort();
	assert.equal(f.request.signal.aborted, true);
	assert.equal(tab.file.source.readOnly, true);
	f.save.resolve(Response.json({ hash: 'b'.repeat(64), encoding: 'utf-8', bom: false, size: 5 }));
	await assert.rejects(saving, { name: 'AbortError' });
});

test('a disconnected session cannot be replaced while its preview is dirty, saving or awaiting close', async (t) => {
	const f = new Fixture(t);
	const tab = await f.open('a');
	const original = f.files.get('a');
	f.sockets.get('/file-session?sessionId=' + tab.file.sessionId).onDisconnected();
	tab.text = { original: 'old', draft: 'changed' };
	await f.files.retry('a');
	assert.equal(tab.file.source.signal.aborted, false);
	assert.equal(f.active.value, tab.id);
	tab.text.original = tab.text.draft;
	tab.saving = true;
	await f.files.retry('a');
	assert.equal(tab.file.source.signal.aborted, false);
	tab.saving = false;
	const attempt = new AbortController();
	assert.equal(f.files.prepareClose('a', attempt.signal), true);
	await f.files.retry('a');
	assert.equal(f.files.get('a'), original);
	assert.deepEqual(f.removed, []);
	attempt.abort();
	assert.equal(tab.file.source.readOnly, false);
	await f.files.retry('a');
	assert.notEqual(f.files.get('a'), original);
	assert.deepEqual(f.removed, ['sessions/' + tab.file.sessionId]);
	assert.equal(tab.file.source.readOnly, true);
});

test('an HTTP upgrade without a valid first attachment is never usable and times out', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const f = new Fixture(t);
	f.files.openFileSession('a', f.connectionId);
	const entry = f.files.get('a');
	await entry.opening;
	const socket = f.sockets.get('/file-session?sessionId=' + entry.session.id);
	socket.onConnected?.();
	assert.equal(entry.state, 'opening');
	assert.equal(f.files.openFile('a', entry.session.id, { name: 'note', path: '/note', size: 1 }, 'new'), false);
	t.mock.timers.tick(15_000);
	assert.equal(socket.closed, 1000);
	assert.equal(entry.state, 'disconnected');
	acknowledge(socket);
	assert.equal(entry.state, 'disconnected');
	assert.equal(entry.attachmentId, undefined);
	assert.deepEqual(f.removed, []);
});

test('rejected or invalid attachments never trigger redial or release a live session', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const f = new Fixture(t);
	const tab = await f.open('a');
	tab.text = { original: 'old', draft: 'changed' };
	const entry = f.files.get('a');
	const path = '/file-session?sessionId=' + entry.session.id;
	const attachment = entry.attachmentId;
	f.sockets.get(path).onDisconnected();
	for (const mode of ['rejected', 'invalid', 'timeout', 'accepted']) {
		await f.files.resume(async () => new Set([entry.session.id]), f.source.signal);
		const next = f.sockets.get(path + '&replaces=' + attachment);
		assert.equal(entry.state, 'opening');
		if (mode === 'rejected') next.onDisconnected(undefined, { code: 1008 });
		if (mode === 'invalid') acknowledge(next, 'invalid');
		if (mode === 'accepted') acknowledge(next);
		t.mock.timers.tick(20_000);
		if (mode === 'accepted') {
			assert.equal(entry.state, 'connected');
			assert.notEqual(entry.attachmentId, attachment);
			assert.equal(next.closed, undefined);
		} else {
			acknowledge(next);
			assert.equal(entry.state, 'disconnected');
			assert.equal(entry.attachmentId, attachment);
			assert.equal(next.closed, mode === 'rejected' ? undefined : 4000);
		}
		assert.equal(f.opened, 1);
		assert.deepEqual(f.removed, []);
		assert.equal(tab.text.draft, 'changed');
	}
});

for (const recovered of [false, true]) {
	test(
		'closing a rejected panel releases only a subsequently confirmed attachment, recovered=' + recovered,
		async (t) => {
			const f = new Fixture(t);
			await f.open('a');
			const entry = f.files.get('a');
			const path = '/file-session?sessionId=' + entry.session.id;
			f.live = [entry.session];
			f.sockets.get(path).onDisconnected();
			await f.files.retry('a');
			const url = path + '&replaces=' + entry.attachmentId;
			f.sockets.get(url).onDisconnected(undefined, { code: 1008 });
			if (recovered) {
				await f.files.retry('a');
				acknowledge(f.sockets.get(url));
			}
			await f.files.closeSession('a');
			assert.deepEqual(f.removed, recovered ? ['sessions/' + entry.session.id] : []);
		},
	);
}

test('a live-session check can recover a disconnect during the read and ignores superseded sockets', async (t) => {
	const f = new Fixture(t);
	const tab = await f.open('a');
	const entry = f.files.get('a');
	const path = '/file-session?sessionId=' + tab.file.sessionId;
	const previous = f.sockets.get(path);
	const pending = Promise.withResolvers();
	const resume = f.files.resume(() => pending.promise, f.source.signal);
	previous.onDisconnected();
	pending.resolve(new Set([entry.session.id]));
	await resume;
	const current = f.sockets.get(path + '&replaces=' + entry.attachmentId);
	assert.equal(entry.state, 'opening');
	acknowledge(previous);
	assert.equal(entry.state, 'opening');
	const receipt = acknowledge(current);
	acknowledge(current);
	assert.equal(entry.attachmentId, receipt);
	assert.equal(entry.state, 'connected');
	assert.equal(f.opened, 1);
});

test('manual retry reattaches the live file session and preserves its preview draft', async (t) => {
	const f = new Fixture(t);
	const tab = await f.open('a');
	const entry = f.files.get('a');
	const path = '/file-session?sessionId=' + tab.file.sessionId;
	const previous = f.sockets.get(path);
	previous.onDisconnected();
	tab.text = { original: 'old', draft: 'changed' };
	f.live = [entry.session];
	const pending = Promise.withResolvers();
	const resume = f.files.resume(() => pending.promise, f.source.signal);
	await f.files.retry('a');
	const current = f.sockets.get(path + '&replaces=' + entry.attachmentId);
	assert.notEqual(current, previous);
	current.onConnected?.();
	assert.equal(entry.state, 'opening');
	const attachment = acknowledge(current);
	acknowledge(previous);
	assert.equal(entry.attachmentId, attachment);
	previous.onDisconnected();
	pending.resolve(new Set());
	await resume;
	assert.equal(entry.state, 'connected');
	assert.equal(f.files.get('a'), entry);
	assert.deepEqual(f.removed, []);
	assert.equal(f.focused, 0);
	assert.equal(tab.file.source.readOnly, false);
	assert.equal(tab.text.draft, 'changed');
});

test('closing a source while checking for a live session cannot reattach its socket', async (t) => {
	const f = new Fixture(t);
	const tab = await f.open('a');
	const entry = f.files.get('a');
	const path = '/file-session?sessionId=' + tab.file.sessionId;
	const previous = f.sockets.get(path);
	previous.onDisconnected();
	const pending = Promise.withResolvers();
	f.live = pending.promise;
	const retry = f.files.retry('a');
	await f.files.closeSession('a');
	pending.resolve([entry.session]);
	await retry;
	assert.equal(f.files.get('a'), undefined);
	assert.equal(f.sockets.get(path), previous);
	assert.equal(tab.file.source.readOnly, true);
	assert.deepEqual(f.removed, ['sessions/' + tab.file.sessionId]);
});

for (const reason of ['offline', 'background', 'aborted']) {
	test(`resume rechecks ${reason} after releasing the missing file session`, async (t) => {
		const f = new Fixture(t);
		await f.open('a');
		f.releasing = Promise.withResolvers();
		f.release = Promise.withResolvers();
		const round = new AbortController();
		const resume = f.files.resume(async () => new Set(), round.signal);
		await f.releasing.promise;
		if (reason === 'aborted') round.abort();
		if (reason === 'offline') f.lifecycle.online = false;
		if (reason === 'background') f.lifecycle.foreground = false;
		f.release.resolve();
		await resume;
		assert.equal(f.opened, 1);
		assert.equal(f.files.get('a').state, 'disconnected');
		f.lifecycle.online = f.lifecycle.foreground = true;
		await f.files.resume(assert.fail, f.source.signal);
		await f.files.get('a').opening;
		assert.equal(f.opened, 2);
		assert.equal(f.removed.length, 1);
	});
}

test('a newer resume waits for the pending release and opens just once', async (t) => {
	const f = new Fixture(t);
	await f.open('a');
	f.releasing = Promise.withResolvers();
	f.release = Promise.withResolvers();
	const round = new AbortController();
	const first = f.files.resume(async () => new Set(), round.signal);
	await f.releasing.promise;
	round.abort();
	const second = f.files.resume(assert.fail, f.source.signal);
	assert.equal(f.opened, 1);
	f.release.resolve();
	await Promise.all([first, second]);
	await f.files.get('a').opening;
	assert.equal(f.opened, 2);
	assert.equal(f.removed.length, 1);
});

test('file retry and missing-session recovery stay bound to the original terminal', async (t) => {
	const f = new Fixture(t);
	const target = {
		connectionId: f.connectionId,
		endpoint: { host: 'alpha', port: 22, fingerprint: 'SHA256:' + 'a'.repeat(43), binding: 'c'.repeat(64) },
	};
	assert.equal(f.files.openSession('a', target), target.endpoint.binding);
	const changed = { ...target, endpoint: { ...target.endpoint, binding: 'd'.repeat(64) } };
	assert.equal(f.files.openSession('a', changed), target.endpoint.binding);
	const original = f.files.get('a');
	await original.opening;
	const socket = f.sockets.get('/file-session?sessionId=' + original.session.id);
	acknowledge(socket);
	socket.onDisconnected();
	await f.files.retry('a');
	const retried = f.files.get('a');
	await retried.opening;
	acknowledge(f.sockets.get('/file-session?sessionId=' + retried.session.id));
	await f.files.resume(async () => new Set(), f.source.signal);
	await f.files.get('a').opening;
	assert.deepEqual(f.terminalRequests, [target, target, target]);
	assert.equal(f.opened, 3);
	assert.deepEqual(f.removed, ['sessions/' + original.session.id, 'sessions/' + retried.session.id]);
});

test('standalone and destination confirmations keep the profile revision selected by the user', async (t) => {
	const f = new Fixture(t);
	const fingerprint = 'SHA256:' + 'a'.repeat(43);
	for (const purpose of ['tab', 'destination']) {
		f.challenge = { state: 'confirm-host', fingerprint };
		f.files.openFileSession(purpose, f.connectionId, purpose);
		const entry = f.files.get(purpose);
		await entry.opening;
		assert.deepEqual(entry.host.address, { host: 'alpha', port: 22 });
		f.challenge = undefined;
		f.files.confirm(purpose);
		await entry.opening;
		const expected = { connectionId: f.connectionId, expectedUpdatedAt: 10 };
		assert.deepEqual(f.requests.slice(-2), [expected, { ...expected, hostKeyFingerprint: fingerprint }]);
		assert.ok(entry.session);
	}
});

for (const timing of ['before', 'after']) {
	test(
		'editing a standalone target ' + timing + ' a confirmation arrives invalidates the pending prompt',
		async (t) => {
			const f = new Fixture(t);
			const challenge = Promise.withResolvers();
			f.challenge = challenge.promise;
			f.files.openFileSession('a', f.connectionId);
			const entry = f.files.get('a');
			await Promise.resolve();

			const edit = () => {
				f.catalog.value = { connections: [{ id: f.connectionId, host: 'beta', port: 23, updatedAt: 11 }] };
			};

			if (timing === 'before') edit();
			challenge.resolve({ state: 'confirm-host', fingerprint: 'SHA256:' + 'a'.repeat(43) });
			await entry.opening;
			if (timing === 'after') {
				assert.equal(entry.state, 'confirm-host');
				edit();
				await Promise.resolve();
			}
			assert.equal(entry.state, 'disconnected');
			assert.equal(entry.host, undefined);
			f.files.confirm('a');
			assert.equal(f.requests.length, 1);
			f.challenge = undefined;
			f.files.openFileSession('b', f.connectionId);
			await f.files.get('b').opening;
			assert.equal(f.requests.at(-1).expectedUpdatedAt, 11);
		},
	);
}

for (const mode of ['foreground', 'manual']) {
	test('a missing standalone file session redials only its original authenticated target on ' + mode, async (t) => {
		const f = new Fixture(t);
		await f.open('a');
		const session = f.files.get('a').session;
		f.catalog.value = { connections: [{ id: f.connectionId, host: 'beta', port: 23, updatedAt: 11 }] };
		const socket = f.sockets.get('/file-session?sessionId=' + session.id);
		socket.onDisconnected();
		f.live = [session];
		await f.files.retry('a');
		const rebound = f.sockets.get(
			'/file-session?sessionId=' + session.id + '&replaces=' + f.files.get('a').attachmentId,
		);
		acknowledge(rebound);
		assert.equal(f.opened, 1);
		assert.equal(f.files.get('a').session, session);
		f.live = [];
		if (mode === 'foreground') await f.files.resume(async () => new Set(), f.source.signal);
		else {
			rebound.onDisconnected();
			await f.files.retry('a');
		}
		await f.files.get('a').opening;
		assert.deepEqual(f.terminalRequests, [{ connectionId: f.connectionId, endpoint: f.origin }]);
		assert.equal(f.opened, 2);
		assert.deepEqual(f.removed, ['sessions/' + session.id]);
	});
}
