import assert from 'node:assert/strict';
import test from 'node:test';
import xterm from '@xterm/headless';
import { effectScope } from 'vue';
import { serializeTerminal } from '../src/browser/terminal/terminal-checkpoint.ts';
import { useSessionTransport } from '../src/browser/use-session-transport.ts';

test('the xterm serializer preserves full rows, scrollback, alternate cells and paste mode across a resize', async (t) => {
	const original = new xterm.Terminal({ cols: 80, rows: 24, scrollback: 2000, allowProposedApi: true });
	const restored = new xterm.Terminal({ cols: 80, rows: 24, scrollback: 2000, allowProposedApi: true });
	t.after(() => {
		original.dispose();
		restored.dispose();
	});

	const write = (terminal, data) => new Promise((resolve) => terminal.write(data, resolve));

	await write(
		original,
		'输出\r\n'.repeat(2100) + '\x1b[?2004h\x1b[?1049h\x1b[H终端\x1b[24;1H' + 'x'.repeat(80) + '\x1b[1;14H',
	);
	const data = await serializeTerminal(original);
	assert.ok(Buffer.byteLength(data) <= 256 << 10);
	await write(restored, data);

	const state = ({ buffer, modes }) => ({
		active: buffer.active.type,
		paste: modes.bracketedPasteMode,
		cursor: [buffer.active.cursorX, buffer.active.cursorY],
		history: buffer.normal.baseY,
		lines: Array.from({ length: buffer.active.length }, (_, i) => buffer.active.getLine(i).translateToString(true)),
	});

	assert.deepEqual(state(restored), state(original));
	for (const terminal of [original, restored]) {
		terminal.resize(48, 16);
		await write(terminal, '继续\x1b[?1049l还原');
	}
	assert.deepEqual(state(restored), state(original));
});

test('a checkpoint only belongs to the socket and shell whose snapshot has finished painting', (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	let ws;
	const send = t.mock.fn(() => true);
	const signal = new AbortController().signal;
	const ctx = {
		signal,
		app: {
			ws: {
				connect(_url, options) {
					ws = options;
					return {
						send,

						close() {},
					};
				},
			},
		},
	};
	const transport = scope.run(() => useSessionTransport(ctx, 'fixture', signal));
	let received;
	transport.subscribe((message) => (received = message));
	const owner = crypto.randomUUID();
	const live = { type: 'checkpoint', attachmentId: owner, generation: 1, offset: 3, cols: 80, rows: 24, data: '中' };
	const snapshot = { ...live, type: 'snapshot', tail: [], incomplete: false, closed: false };
	ws.onMessage(null, { data: JSON.stringify(snapshot) });
	transport.checkpoint(live);
	assert.equal(send.mock.callCount(), 0);
	transport.ready(received);
	transport.checkpoint(live);
	assert.equal(send.mock.callCount(), 1);
	transport.checkpoint({ ...live, attachmentId: crypto.randomUUID() });
	transport.checkpoint({ ...live, generation: 2 });
	transport.checkpoint({ ...live, data: '\x1b'.repeat(100000) });
	ws.onDisconnected();
	transport.checkpoint(live);
	assert.equal(send.mock.callCount(), 1);
	ws.onMessage(null, { data: JSON.stringify({ ...snapshot, attachmentId: crypto.randomUUID() }) });
	transport.ready(received);
	transport.checkpoint(live);
	assert.equal(send.mock.callCount(), 1);
});
