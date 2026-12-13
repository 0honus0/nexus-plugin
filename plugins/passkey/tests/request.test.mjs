import assert from 'node:assert/strict';
import test from 'node:test';
import { registerPasskey, signInWithPasskey } from '../src/browser/passkey-client-api.ts';

function browser(t) {
	for (const [key, value] of Object.entries({
		isSecureContext: true,
		location: new URL('https://nexus.example'),
		PublicKeyCredential: class {},
	})) {
		const previous = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { configurable: true, value });
		t.after(() => {
			if (previous) Object.defineProperty(globalThis, key, previous);
			else delete globalThis[key];
		});
	}
}

test('sign-in bounds the network request and response body independently of the login action', async (t) => {
	browser(t);
	const owner = new AbortController();
	const deadlines = [];
	t.mock.method(AbortSignal, 'timeout', (ms) => {
		assert.equal(ms, 15_000);
		const deadline = new AbortController();
		deadlines.push(deadline);
		return deadline.signal;
	});

	const action = { signal: owner.signal, baseURL: '/test/', onComplete: assert.fail };
	let body;
	t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
		function expire() {
			deadlines.at(-1)?.abort(new DOMException('test deadline', 'TimeoutError'));
			signal.throwIfAborted();
			assert.fail('the request has no deadline');
		}

		if (!body) expire();
		return {
			ok: true,

			json: async () => expire(),
		};
	});

	for (body of [false, true]) {
		await assert.rejects(signInWithPasskey(action), { name: 'TimeoutError' });
		assert.equal(owner.signal.aborted, false);
	}
	assert.equal(deadlines.length, 2);
});

test('closing a view still aborts a registration waiting for options', async (t) => {
	browser(t);
	const owner = new AbortController();
	const http = {
		async json(_path, _schema, { signal }) {
			owner.abort();
			signal.throwIfAborted();
			assert.fail('the view stopped owning the request');
		},
	};
	await assert.rejects(registerPasskey({ app: { http } }, owner.signal), { name: 'AbortError' });
});
