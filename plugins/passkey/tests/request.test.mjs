import assert from 'node:assert/strict';
import test from 'node:test';
import { PluginHttpError } from 'nexus-terminal/browser';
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

test('sign-in gives each request its own deadline independent of the login action', async (t) => {
	browser(t);
	const owner = new AbortController();
	const deadlines = [];
	t.mock.method(AbortSignal, 'timeout', (ms) => {
		assert.equal(ms, 15_000);
		const deadline = new AbortController();
		deadlines.push(deadline);
		return deadline.signal;
	});
	const http = {
		async json(step, _schema, { signal, body }) {
			assert.equal(step, 'options');
			assert.deepEqual(body, { origin: location.origin });
			signal.throwIfAborted();
			deadlines.at(-1).abort(new DOMException('test deadline', 'TimeoutError'));
			signal.throwIfAborted();
		},
	};
	const action = { signal: owner.signal, http, onComplete: assert.fail };
	for (let i = 0; i < 2; i++) {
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

function registration(t, { phase = 'verify', failure, abort } = {}) {
	browser(t);
	const owner = new AbortController();
	const blob = new Uint8Array([1]).buffer;
	const old = Object.getOwnPropertyDescriptor(navigator, 'credentials');
	Object.defineProperty(navigator, 'credentials', {
		configurable: true,
		value: {
			async create() {
				if (phase === 'authenticator') throw failure;
				return {
					id: 'AQ',
					rawId: blob,
					response: { attestationObject: blob, clientDataJSON: blob },
					type: 'public-key',

					getClientExtensionResults: () => ({}),
				};
			},
		},
	});
	t.after(() => {
		if (old) Object.defineProperty(navigator, 'credentials', old);
		else delete navigator.credentials;
	});
	const calls = [];
	const result = { id: 'AQ', name: 'fixture', origin: 'https://nexus.example', createdAt: 0 };
	const http = {
		async json(path, _schema, { signal }) {
			calls.push(path);
			if (path.endsWith('/options')) {
				if (phase === 'options') throw failure;
				return { transaction: 'AQ', options: { challenge: 'AQ', user: { id: 'AQ' } } };
			}
			if (abort) owner.abort();
			signal.throwIfAborted();
			if (failure) throw failure;
			return result;
		},
	};
	return {
		calls,
		result,

		submit: () => registerPasskey({ app: { http } }, owner.signal),
	};
}

test('only a transport failure while receiving registration verification makes its receipt unknown', async (t) => {
	for (const failure of [new TypeError('connection lost'), new DOMException('deadline', 'TimeoutError')]) {
		await t.test(failure.name, async (t) => {
			const { calls, submit } = registration(t, { failure });
			await assert.rejects(
				submit(),
				(error) => error.message === 'PASSKEY_REGISTRATION_UNCONFIRMED' && error.cause === failure,
			);
			assert.deepEqual(calls, ['/passkeys/options', '/passkeys/verify']);
		});
	}
});

test('registration distinguishes a usable receipt, explicit rejection and cancellation from an unknown receipt', async (t) => {
	await t.test('success', async (t) => {
		const { submit, result } = registration(t);
		assert.equal(await submit(), result);
	});
	await t.test('early options failure', async (t) => {
		const failure = new TypeError('options network loss');
		const { calls, submit } = registration(t, { failure, phase: 'options' });
		await assert.rejects(submit(), (error) => error === failure);
		assert.deepEqual(calls, ['/passkeys/options']);
	});
	await t.test('authenticator dismiss', async (t) => {
		const { calls, submit } = registration(t, {
			failure: new DOMException('dismissed', 'NotAllowedError'),
			phase: 'authenticator',
		});
		await assert.rejects(submit(), (error) => error.message !== 'PASSKEY_REGISTRATION_UNCONFIRMED');
		assert.deepEqual(calls, ['/passkeys/options']);
	});
	await t.test('explicit server response', async (t) => {
		const failure = new PluginHttpError(422, 'PASSKEY_REGISTRATION_FAILED');
		const { calls, submit } = registration(t, { failure });
		await assert.rejects(submit(), (error) => error === failure);
		assert.deepEqual(calls, ['/passkeys/options', '/passkeys/verify']);
	});
	await t.test('view abort', async (t) => {
		const { calls, submit } = registration(t, { failure: new TypeError('network'), abort: true });
		await assert.rejects(submit(), { name: 'AbortError' });
		assert.deepEqual(calls, ['/passkeys/options', '/passkeys/verify']);
	});
});

test('passkey login preserves explicit rejection from the scoped login client', async (t) => {
	browser(t);
	const signal = new AbortController().signal;
	const failure = new PluginHttpError(401, 'PASSKEY_LOGIN_FAILED');
	const http = {
		async json(step) {
			assert.equal(step, 'options');
			throw failure;
		},
	};
	await assert.rejects(signInWithPasskey({ http, signal, onComplete: assert.fail }), (error) => error === failure);
});

test('passkey notifications only use declared failure codes and do not outlive their action', async (t) => {
	const { reportPasskeyFailure } = await import('../src/browser/passkey-client-api.ts');
	const report = t.mock.fn();
	const controller = new AbortController();
	const context = { signal: new AbortController().signal, app: { log: { report } } };
	for (const cause of [
		new Error('PASSKEY_BUSY'),
		new PluginHttpError(400, 'PASSKEY_ADDED'),
		new PluginHttpError(429, 'PASSKEY_BUSY'),
		new DOMException('dismiss', 'NotAllowedError'),
	]) {
		reportPasskeyFailure(context, cause, controller.signal);
	}
	controller.abort();
	reportPasskeyFailure(context, new PluginHttpError(429, 'PASSKEY_BUSY'), controller.signal);
	assert.deepEqual(
		report.mock.calls.map(({ arguments: [entry] }) => entry.code),
		['PASSKEY_OPERATION_FAILED', 'PASSKEY_OPERATION_FAILED', 'PASSKEY_BUSY', 'PASSKEY_CANCELLED'],
	);
});
