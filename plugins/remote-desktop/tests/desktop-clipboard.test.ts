import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { DesktopClipboard } from '../src/browser/adapters/desktop-clipboard.js';

class ClipboardSurface extends EventTarget {
	contains(element: unknown): boolean {
		return element === this;
	}
}

test('only the focused session synchronizes with the system clipboard', async () => {
	const saved = Object.fromEntries(
		['document', 'navigator', 'window'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
	);
	const first = new ClipboardSurface();
	const second = new ClipboardSurface();
	const writes: string[] = [];
	const initialRead = Promise.withResolvers<string>();
	const started = Promise.withResolvers<void>();
	let active = first;
	let documentFocus = first;

	let systemRead = () => {
		started.resolve();
		return initialRead.promise;
	};

	Object.defineProperties(globalThis, {
		window: { configurable: true, value: new EventTarget() },
		document: {
			configurable: true,
			value: {
				get activeElement() {
					return documentFocus;
				},
			},
		},
		navigator: {
			configurable: true,
			value: {
				permissions: { query: async () => ({ state: 'granted' }) },
				clipboard: {
					readText: () => systemRead(),

					writeText: async (text: string) => {
						writes.push(text);
					},
				},
			},
		},
	});
	const sent: string[] = [];
	const panels: string[] = [];
	const firstClipboard = new DesktopClipboard(first as unknown as HTMLElement, {
		send(text) {
			sent.push('first: ' + text);
		},

		onReceive(text) {
			panels.push('first: ' + text);
		},

		ownsSystemClipboard: () => active === first,

		onFailure: assert.fail,
	});
	const secondClipboard = new DesktopClipboard(second as unknown as HTMLElement, {
		send(text) {
			sent.push('second: ' + text);
		},

		onReceive(text) {
			panels.push('second: ' + text);
		},

		ownsSystemClipboard: () => active === second,

		onFailure: assert.fail,
	});
	try {
		first.dispatchEvent(new Event('focusin'));
		await started.promise;
		active = documentFocus = second;
		initialRead.resolve('outdated text');
		await setImmediate();
		assert.deepEqual(sent, []);

		firstClipboard.receive('background text');
		assert.deepEqual(panels, ['first: background text']);
		assert.deepEqual(writes, []);

		secondClipboard.receive('foreground text');
		assert.deepEqual(panels, ['first: background text', 'second: foreground text']);
		assert.deepEqual(writes, ['foreground text']);

		systemRead = async () => 'current local text';
		second.dispatchEvent(new Event('focusin'));
		await setImmediate();
		assert.deepEqual(sent, ['second: current local text']);
	} finally {
		firstClipboard.close();
		secondClipboard.close();
		for (const [key, descriptor] of Object.entries(saved)) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});
