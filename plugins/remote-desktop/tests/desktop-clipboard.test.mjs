import assert from 'node:assert/strict';
import test from 'node:test';
import { DesktopClipboard } from '../src/browser/adapters/desktop-clipboard.ts';

test('an outstanding system clipboard read cannot reach an unfocused or closed desktop', async (t) => {
	const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
	let pending;
	Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
	Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: () => pending.promise } });
	t.after(() => {
		if (original) Object.defineProperty(globalThis, 'window', original);
		else delete globalThis.window;
		if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
		else delete navigator.clipboard;
	});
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
