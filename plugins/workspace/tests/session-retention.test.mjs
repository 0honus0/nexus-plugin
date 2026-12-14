import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, nextTick, ref } from 'vue';
import { useSshRecovery } from '../src/browser/use-ssh-recovery.ts';
import { useWorkspaceSessions } from '../src/browser/use-workspace-sessions.ts';
import { TerminalInput } from '../src/browser/terminal/terminal-input.ts';
import { fitTerminalDimensions, useSessionTransport } from '../src/browser/use-session-transport.ts';
import { SessionHistoryPageSchema, SessionListResponseSchema } from '../src/shared/workspace-types.ts';

const snapshotAttachment = crypto.randomUUID();

function snapshotFrame(generation, attachmentId = snapshotAttachment) {
	return JSON.stringify({
		type: 'snapshot',
		attachmentId,
		data: '',
		offset: 0,
		tail: [],
		incomplete: false,
		cols: 80,
		rows: 24,
		closed: false,
		generation,
	});
}

test('workspace accepts 64 sessions and 256 KiB UTF-8 history pages', () => {
	const items = Array.from({ length: 64 }, () => ({
		id: crypto.randomUUID(),
		connectionId: crypto.randomUUID(),
		endpoint: { host: 'fixture', port: 22, fingerprint: 'SHA256:' + 'A'.repeat(43), binding: 'e'.repeat(64) },
		name: 'session',
		state: 'attached',
		markedForSuspend: false,
		createdAt: 1,
		terminal: 'running',
	}));
	assert.equal(SessionListResponseSchema.safeParse({ items }).success, true);
	assert.equal(SessionListResponseSchema.safeParse({ items: [...items, items[0]] }).success, false);
	const page = { data: '字'.repeat(87381) + 'x', before: null, truncated: false };
	assert.equal(SessionHistoryPageSchema.safeParse(page).success, true);
	assert.equal(SessionHistoryPageSchema.safeParse({ ...page, data: page.data + 'x' }).success, false);
});

test('a detached terminal backs off until its original deadline even across an offline interval', (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	let now = 1000;
	t.mock.method(performance, 'now', () => now);
	let online = true;
	let socket;
	const ctx = {
		signal: new AbortController().signal,
		app: {
			ws: {
				connect(_path, options) {
					socket = options;
					return { close() {} };
				},
			},
		},
	};
	const view = new AbortController();
	const transport = scope.run(() =>
		useSessionTransport(ctx, 'fixture', view.signal, {
			suspended: () => false,

			canReconnect: () => online,
		}),
	);
	transport.subscribe(() => {});
	const snapshot = snapshotFrame(0);
	socket.onMessage(null, { data: snapshot });
	socket.onDisconnected();
	for (const delay of [1000, 2000, 4000, 5000, 5000, 5000]) {
		assert.equal(socket.autoReconnect.retries(), true);
		assert.equal(socket.autoReconnect.delay(), delay);
		now += delay;
		socket.onDisconnected();
	}
	online = false;
	assert.equal(socket.autoReconnect.retries(), false);
	socket.autoReconnect.onFailed();
	now = 110000;
	online = true;
	transport.recover();
	for (let i = 0; i < 6; i++) assert.equal(socket.autoReconnect.retries(), true);
	now = 116000;
	assert.equal(socket.autoReconnect.retries(), false);
	socket.onMessage(null, { data: snapshot });
	socket.onDisconnected();
	assert.equal(socket.autoReconnect.retries(), true);
	assert.equal(socket.autoReconnect.delay(), 1000);
	view.abort();
	assert.equal(socket.autoReconnect.retries(), false);
});

test('terminal input respects both Rust limits and preserves command and paste boundaries', (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const signal = new AbortController().signal;
	const generation = 0xffffffff;
	let socket;
	let failAt = Infinity;
	const frames = [];
	const ctx = {
		signal,
		app: {
			ws: {
				connect(_path, options) {
					socket = options;
					return {
						close() {},

						send(text, buffer) {
							assert.equal(buffer, false);
							assert.ok(Buffer.byteLength(text) <= 65536);
							const message = JSON.parse(text);
							assert.equal(message.generation, generation);
							assert.equal(message.type, 'input');
							assert.ok(message.data.length <= 8192);
							assert.ok(message.data.isWellFormed());
							frames.push(message.data);
							return frames.length !== failAt;
						},
					};
				},
			},
		},
	};
	const transport = scope.run(() => useSessionTransport(ctx, 'fixture', signal));
	transport.subscribe((message) => transport.ready(message));
	socket.onMessage(null, {
		data: snapshotFrame(generation),
	});
	const input = new TerminalInput(transport);
	t.after(() => input.dispose());
	const sent = [];
	input.onSent((data, predict) => sent.push({ data, predict }));
	assert.equal(input.send('a'), true);
	assert.deepEqual(frames.splice(0), ['a']);
	assert.deepEqual(sent.splice(0), [{ data: 'a', predict: true }]);

	const command = '字'.repeat(22000) + '\nend';
	assert.equal(input.command(command), true);
	const expected = command.replace('\n', '\r') + '\r';
	assert.equal(frames.splice(0).join(''), expected);
	assert.deepEqual(sent.splice(0), [{ data: expected, predict: false }]);

	for (const paste of [
		'x'.repeat(40000),
		'\0'.repeat(30000),
		'x'.repeat(8191) + '🚀'.repeat(12000),
		'\x1b[200~' + '"\\字'.repeat(18000) + '\x1b[201~',
	]) {
		assert.equal(input.send(paste), true);
		assert.equal(frames.splice(0).join(''), paste);
		assert.deepEqual(sent.splice(0), [{ data: paste, predict: true }]);
	}

	failAt = 2;
	assert.equal(input.send('x'.repeat(100000)), false);
	assert.equal(frames.length, 2);
	assert.deepEqual(sent, []);
});

test('terminal fit ignores transient geometry and bounds each dimension before resizing', () => {
	assert.equal(fitTerminalDimensions(undefined), undefined);
	assert.equal(fitTerminalDimensions({ cols: 9, rows: 24 }), undefined);
	assert.equal(fitTerminalDimensions({ cols: 80, rows: 2 }), undefined);
	assert.equal(fitTerminalDimensions({ cols: NaN, rows: 24 }), undefined);
	assert.deepEqual(fitTerminalDimensions({ cols: 80, rows: 24 }), { cols: 80, rows: 24 });
	assert.deepEqual(fitTerminalDimensions({ cols: 800, rows: 24 }), { cols: 500, rows: 24 });
	assert.deepEqual(fitTerminalDimensions({ cols: 80, rows: 300 }), { cols: 80, rows: 200 });
	assert.deepEqual(fitTerminalDimensions({ cols: 960, rows: 270 }), { cols: 500, rows: 200 });
});

test('a file preview can veto release after transfer confirmation and a failed release resumes editing', async (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const request = Promise.withResolvers();
	const started = Promise.withResolvers();
	const signal = new AbortController().signal;
	const session = { id: crypto.randomUUID(), state: 'attached', attachmentId: crypto.randomUUID() };
	let hasDraft = true;
	let attempt;
	let calls = 0;
	const failures = [];
	const ctx = {
		signal,

		use: () => () => {},

		app: {
			lifecycle: { state: { value: { foreground: true } } },
			state: { subscribe: () => () => {} },
			http: {
				json: (path) => {
					assert.equal(path, 'sessions/' + session.id + '/release');
					calls++;
					started.resolve();
					return request.promise;
				},
			},
			log: { report: (event) => failures.push(event) },
		},
	};
	const view = {
		signal,

		onBeforeClose: () => () => {},
	};
	const source = scope.run(() =>
		useWorkspaceSessions({
			view,
			ctx,

			hasPendingFiles: () => true,

			prepareFileClose(id, pending) {
				assert.equal(id, session.id);
				if (hasDraft) return false;
				attempt = pending;
				return true;
			},
		}),
	);
	source.add(session);
	source.confirmAttachment(session.id, session.attachmentId);
	const vetoed = source.close(session.id);
	source.answer(true);
	await vetoed;
	assert.equal(calls, 0);
	assert.equal(source.tabs.value.length, 1);
	hasDraft = false;
	const closing = source.close(session.id);
	source.answer(true);
	await started.promise;
	assert.equal(attempt.aborted, false);
	request.reject(new Error('release failed'));
	await closing;
	assert.equal(attempt.aborted, true);
	assert.equal(failures.length, 1);
	assert.equal(source.tabs.value.length, 1);
});

test('creating a terminal and confirming removal of a suspended session cannot hide one another', async (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const signal = new AbortController().signal;
	const pending = Promise.withResolvers();
	const json = t.mock.fn(() => pending.promise);
	let state;
	const ctx = {
		signal,

		use: () => () => {},

		app: {
			lifecycle: { state: { value: { foreground: true } } },
			state: {
				subscribe(_topic, _schema, handlers) {
					state = handlers;
					return () => {};
				},
			},
			http: { json },
			log: { report: assert.fail },
		},
	};
	const view = {
		signal,

		onBeforeClose: () => () => {},
	};
	const source = scope.run(() => useWorkspaceSessions({ ctx, view }));
	source.connections.value = {
		catalog: { value: { connections: [{ id: 'saved', type: 'ssh', credentialTarget: null, tags: [] }] } },
	};
	state.updated({ items: [{ id: 'old', state: 'suspended', markedForSuspend: true, terminal: 'running' }] });
	source.start('saved');
	source.requestCloseSuspended('old', 'selected');
	pending.resolve({ result: { state: 'created', session: { id: 'new', state: 'attached' } } });
	await pending.promise;
	await Promise.resolve();
	assert.equal(source.active.value, 'new');
	assert.equal(source.suspendedClose.value, undefined);
	source.requestCloseSuspended('old', 'selected');
	assert.equal(source.suspendedClose.value.id, 'old');
	assert.equal(source.suspendedClose.value.actionName, 'selected');
	source.start('saved');
	assert.equal(json.mock.callCount(), 1);
});

test('a synchronous socket failure leaves the consumer mounted for recovery', (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const view = new AbortController();
	const report = t.mock.fn();
	let socket;
	const connect = t.mock.fn((_path, options) => {
		if (!socket) {
			socket = options;
			throw new Error('connection refused');
		}
		socket = options;
		return { close() {} };
	});
	const ctx = { signal: new AbortController().signal, app: { log: { report }, ws: { connect } } };
	const transport = scope.run(() =>
		useSessionTransport(ctx, 'fixture', view.signal, {
			suspended: () => false,

			canReconnect: () => true,
		}),
	);
	transport.subscribe((message) => transport.ready(message));
	assert.equal(transport.connecting.value, false);
	assert.equal(report.mock.callCount(), 1);
	transport.recover();
	assert.equal(connect.mock.callCount(), 2);
	socket.onMessage(null, {
		data: snapshotFrame(1),
	});
	assert.equal(transport.canInput.value, true);
	view.abort();
	transport.recover();
	assert.equal(connect.mock.callCount(), 2);
	assert.equal(transport.canInput.value, false);
});

test('late terminal paints cannot enable input for a detached, replaced or closed stream', (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const view = new AbortController();
	let options;

	const connect = (_url, handlers) => {
		options = handlers;
		return { close() {} };
	};

	const ctx = { signal: new AbortController().signal, app: { ws: { connect } } };
	const transport = scope.run(() => useSessionTransport(ctx, 'fixture', view.signal));
	const snapshots = [];
	transport.subscribe((message) => snapshots.push(message));

	const receive = (generation) =>
		options.onMessage(null, {
			data: snapshotFrame(generation),
		});

	receive(1);
	options.onDisconnected();
	transport.ready(snapshots[0]);
	assert.equal(transport.canInput.value, false);
	receive(2);
	receive(3);
	transport.ready(snapshots[1]);
	assert.equal(transport.canInput.value, false);
	transport.ready(snapshots[2]);
	assert.equal(transport.canInput.value, true);
	view.abort();
	receive(4);
	transport.ready(snapshots[2]);
	assert.equal(snapshots.length, 3);
	assert.equal(transport.canInput.value, false);
});

test('only the first valid snapshot of each local socket confirms ownership', (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const view = new AbortController();
	const attachments = [];
	let socket;
	const ctx = {
		signal: view.signal,
		app: {
			ws: {
				connect(_url, options) {
					socket = options;
					return { close() {} };
				},
			},
		},
	};
	const transport = scope.run(() =>
		useSessionTransport(ctx, 'fixture', view.signal, {
			suspended: () => true,

			canReconnect: () => true,

			onAttached: (id) => attachments.push(id),
		}),
	);
	transport.subscribe((message) => transport.ready(message));
	const earlier = socket;
	const missing = JSON.parse(snapshotFrame(0));
	delete missing.attachmentId;
	earlier.onMessage(null, { data: JSON.stringify(missing) });
	assert.equal(transport.attached.value, false);
	earlier.onDisconnected(null, { code: 1008 });
	assert.equal(earlier.autoReconnect.retries(), false);
	earlier.autoReconnect.onFailed();
	transport.recover();
	earlier.onMessage(null, { data: snapshotFrame(0) });
	assert.deepEqual(attachments, []);
	const current = crypto.randomUUID();
	socket.onMessage(null, { data: snapshotFrame(0, current) });
	socket.onMessage(null, { data: snapshotFrame(1, current) });
	socket.onMessage(null, { data: snapshotFrame(1) });
	assert.deepEqual(attachments, [current]);
	socket.onDisconnected(null, { code: 1006 });
	assert.equal(socket.autoReconnect.retries(), true);
	const next = crypto.randomUUID();
	socket.onMessage(null, { data: snapshotFrame(1, next) });
	assert.deepEqual(attachments, [current, next]);
});

test('switching tabs or closing the window cancels pending SSH recovery and ignores late replies', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const scope = effectScope();
	t.after(() => scope.stop());
	const view = new AbortController();
	const selected = ref(true);
	const transport = { attached: ref(true), sshLost: ref(true) };
	const attempts = [];

	const json = (_url, _schema, { signal }) => {
		const attempt = Promise.withResolvers();
		attempts.push({ ...attempt, signal });
		return attempt.promise;
	};

	const ctx = { signal: new AbortController().signal, app: { http: { json } } };
	const recovery = scope.run(() =>
		useSshRecovery(
			ctx,
			'fixture',
			view.signal,
			() => selected.value,
			transport,
			() => true,
		),
	);
	t.mock.timers.tick(2000);
	assert.equal(attempts.length, 1);
	selected.value = false;
	await nextTick();
	assert.equal(attempts[0].signal.aborted, true);
	selected.value = true;
	await nextTick();
	recovery.retry();
	assert.equal(attempts.length, 2);
	attempts[0].resolve({ result: { state: 'confirm-host' } });
	await attempts[0].promise;
	assert.equal(recovery.host.value, undefined);
	assert.equal(recovery.phase.value, 'dialing');
	view.abort();
	assert.equal(attempts[1].signal.aborted, true);
	attempts[1].resolve({ result: { state: 'confirm-host' } });
	await attempts[1].promise;
	assert.equal(recovery.host.value, undefined);
	t.mock.timers.tick(60000);
	assert.equal(attempts.length, 2);
});

test('a stale unchanged rename cannot undo a later suspended session name', async (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const signal = new AbortController().signal;
	const initial = {
		id: crypto.randomUUID(),
		outputLogId: crypto.randomUUID(),
		state: 'suspended',
		terminal: 'running',
		markedForSuspend: true,
		name: 'Before',
	};
	const json = t.mock.fn(async (_path, _schema, { body }) => ({ ...initial, name: JSON.parse(body).name }));
	let state;
	const ctx = {
		signal,

		use: () => () => {},

		app: {
			lifecycle: { state: { value: { foreground: true } } },
			state: {
				subscribe(_topic, _schema, handlers) {
					state = handlers;
					return () => {};
				},
			},
			http: { json },
			log: { report: assert.fail },
		},
	};
	const view = {
		signal,

		onBeforeClose: () => () => {},
	};
	const source = scope.run(() => useWorkspaceSessions({ ctx, view }));
	state.updated({ items: [initial] });
	const original = source.suspended.value[0];
	state.updated({ items: [{ ...initial, name: 'Saved elsewhere' }] });
	await source.renameSuspended(original, original.name);
	assert.equal(json.mock.callCount(), 0);
	assert.equal(source.suspended.value[0].name, 'Saved elsewhere');

	await source.renameSuspended(source.suspended.value[0], 'Edited');
	assert.equal(json.mock.callCount(), 1);
	const [path, , options] = json.mock.calls[0].arguments;
	assert.equal(path, 'sessions/' + initial.id + '/suspended');
	assert.equal(options.method, 'PATCH');
	assert.deepEqual(JSON.parse(options.body), { name: 'Edited', logId: initial.outputLogId });
	assert.equal(source.suspended.value[0].name, 'Edited');
});
