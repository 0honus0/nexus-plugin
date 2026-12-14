import assert from 'node:assert/strict';
import test from 'node:test';
import { DesktopClipboard } from '../src/browser/adapters/desktop-clipboard.ts';

function installClipboard(t, stub) {
	const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
	Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
	Object.defineProperty(navigator, 'clipboard', { configurable: true, value: stub });
	t.after(() => {
		if (original) Object.defineProperty(globalThis, 'window', original);
		else delete globalThis.window;
		if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
		else delete navigator.clipboard;
	});
}

test('an outstanding system clipboard read cannot reach an unfocused or closed desktop', async (t) => {
	let pending;
	installClipboard(t, { readText: () => pending.promise });
	let focused = true;
	const desktop = new DesktopClipboard(new EventTarget(), {
		ownsSystemClipboard: () => focused,

		send: assert.fail,
		onReceive: assert.fail,
		onFailure: assert.fail,
	});
	for (const outcome of ['current', 'switched', 'closed']) {
		focused = true;
		pending = Promise.withResolvers();
		const reading = desktop.readSystem();
		if (outcome === 'switched') focused = false;
		if (outcome === 'closed') desktop.close();
		pending.resolve('first\r\nsecond');
		if (outcome === 'current') assert.equal(await reading, 'first\nsecond');
		else await assert.rejects(reading, /CLIPBOARD_UNAVAILABLE/);
	}
});

test('only the foreground desktop writes received text and oversized UTF-8 text never reaches the peer', async (t) => {
	const writes = [];
	const panel = [];
	const sent = [];
	const failures = [];
	installClipboard(t, { writeText: async (value) => writes.push(value) });
	let focused = false;
	const desktop = new DesktopClipboard(new EventTarget(), {
		ownsSystemClipboard: () => focused,

		send: (value) => sent.push(value),

		onReceive: (value) => panel.push(value),

		onFailure: (error) => failures.push(error.code),
	});
	desktop.receive('background');
	assert.deepEqual(writes, []);
	focused = true;
	desktop.receive('foreground\r\ntext');
	assert.deepEqual(writes, ['foreground\ntext']);
	assert.deepEqual(panel, ['background', 'foreground\ntext']);
	const oversized = '字'.repeat(350000);
	await assert.rejects(desktop.paste(oversized), { reason: 'too-large' });
	desktop.receive(oversized);
	assert.deepEqual(failures, ['input_failed']);
	assert.deepEqual(sent, []);
	await desktop.paste('local\rtext');
	assert.deepEqual(sent, ['local\ntext']);
	desktop.close();
	desktop.receive('late');
	await assert.rejects(desktop.paste('late'), /CLIPBOARD_UNAVAILABLE/);
	assert.deepEqual(writes, ['foreground\ntext']);
	assert.deepEqual(panel, ['background', 'foreground\ntext']);
});
