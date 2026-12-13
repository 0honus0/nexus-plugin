import assert from 'node:assert/strict';
import test from 'node:test';
import { requestDesktopModes, requestDesktopSession } from '../src/browser/desktop-session-client.ts';

const input = { connectionId: crypto.randomUUID(), mode: 'guacamole', display: { width: 960, height: 640, dpi: 96 } };
const probeId = 'A'.repeat(43);
const pending = { kind: 'pending', probeId };

test('gateway discovery ends on timeout or disposal and retry gets a fresh signal', async (t) => {
	const owner = new AbortController();
	const deadline = new AbortController();
	t.mock.method(AbortSignal, 'timeout', (ms) => {
		assert.equal(ms, 5000);
		return deadline.signal;
	});

	const http = {
		async json(path, schema, { signal }) {
			assert.equal(path, '/modes');
			if (!deadline.signal.aborted) deadline.abort(new DOMException('test deadline', 'TimeoutError'));
			signal.throwIfAborted();
			return schema.parse({ guacamole: true });
		},
	};

	await assert.rejects(requestDesktopModes(http, owner.signal), { name: 'TimeoutError' });
	assert.equal(owner.signal.aborted, false);
	t.mock.restoreAll();
	assert.deepEqual(await requestDesktopModes(http, owner.signal), { guacamole: true });
	owner.abort();
	await assert.rejects(requestDesktopModes(http, owner.signal), { name: 'AbortError' });
});

test('RDP admission polls once per attempt until the original probe completes', async () => {
	const calls = [];
	const http = {
		async json(path, schema, options) {
			calls.push(path);
			assert.deepEqual(JSON.parse(options.body), path === '/sessions' ? input : { probeId });
			return schema.parse({ result: calls.length < 3 ? pending : { kind: 'guacamole', ticket: 'B'.repeat(43) } });
		},

		request: assert.fail,
	};
	const result = await requestDesktopSession(http, input, new AbortController().signal);
	assert.equal(result.kind, 'guacamole');
	assert.deepEqual(calls, ['/sessions', '/sessions/poll', '/sessions/poll']);
});

test('a late admission after view disposal is cancelled without polling', async () => {
	const controller = new AbortController();
	const reply = Promise.withResolvers();
	const calls = [];
	const http = {
		async json(path, schema) {
			calls.push(path);
			return schema.parse(await reply.promise);
		},

		async request(path, options) {
			calls.push([path, JSON.parse(options.body), options.signal.aborted]);
		},
	};
	const session = requestDesktopSession(http, input, controller.signal);
	controller.abort();
	reply.resolve({ result: pending });
	await assert.rejects(session, { name: 'AbortError' });
	assert.deepEqual(calls, ['/sessions', ['/sessions/cancel', { probeId }, false]]);
});

test('aborting an in-flight poll cancels only that probe', async () => {
	const controller = new AbortController();
	const polling = Promise.withResolvers();
	const cancellations = [];
	const http = {
		async json(path, schema, options) {
			if (path === '/sessions') return schema.parse({ result: pending });
			polling.resolve();
			return new Promise((_, reject) =>
				options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }),
			);
		},

		async request(path, options) {
			cancellations.push([path, JSON.parse(options.body), options.signal.aborted]);
		},
	};
	const session = requestDesktopSession(http, input, controller.signal);
	await polling.promise;
	controller.abort();
	await assert.rejects(session, { name: 'AbortError' });
	assert.deepEqual(cancellations, [['/sessions/cancel', { probeId }, false]]);
});

test('late final responses never reach a closed desktop', async () => {
	for (const stage of ['/sessions', '/sessions/poll']) {
		const controller = new AbortController();
		const requested = Promise.withResolvers();
		const reply = Promise.withResolvers();
		const http = {
			async json(path, schema) {
				if (path !== stage) return schema.parse({ result: pending });
				requested.resolve();
				return schema.parse(await reply.promise);
			},

			request: assert.fail,
		};
		const session = requestDesktopSession(http, input, controller.signal);
		await requested.promise;
		controller.abort();
		reply.resolve({ result: { kind: 'guacamole', ticket: 'B'.repeat(43) } });
		await assert.rejects(session, { name: 'AbortError' });
	}
});

test('mobile input releases held keys and detaches all listeners at disposal', async (t) => {
	const { attachMobileInput } = await import('../src/browser/adapters/desktop-mobile-input.ts');
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
	Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
	t.after(() => {
		if (previous) Object.defineProperty(globalThis, 'window', previous);
		else delete globalThis.window;
	});
	const field = new EventTarget();
	const keys = [];
	const texts = [];
	const dispose = attachMobileInput(
		field,
		(text) => texts.push(text),
		(key, down) => {
			keys.push([key.code, down]);
			return true;
		},
		() => true,
	);

	const enter = () => field.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter', code: 'Enter' }));

	enter();
	dispose();
	field.value = 'remaining';
	enter();
	field.dispatchEvent(Object.assign(new Event('compositionend'), { data: 'text' }));
	window.dispatchEvent(new Event('blur'));
	assert.deepEqual(keys, [
		['Enter', true],
		['Enter', false],
	]);
	assert.deepEqual(texts, []);
	assert.equal(field.value, 'remaining');
});
