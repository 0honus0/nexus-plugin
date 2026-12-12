import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope } from 'vue';
import { useSessionTransport } from '../src/browser/use-session-transport.ts';
import { SessionHistoryPageSchema, SessionListResponseSchema } from '../src/shared/workspace-types.ts';

test('workspace accepts 64 sessions and 256 KiB UTF-8 history pages', () => {
	const items = Array.from({ length: 64 }, () => ({
		id: crypto.randomUUID(),
		connectionId: crypto.randomUUID(),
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
	const snapshot = JSON.stringify({ type: 'snapshot', data: '', cols: 80, rows: 24, closed: false, generation: 0 });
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
