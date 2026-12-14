import assert from 'node:assert/strict';
import test from 'node:test';
import { PluginHttpError } from 'nexus-terminal/browser';
import { oidcFailureCode, resumeOidcSignIn, signInWithOidc } from '../src/browser/oidc-client-api.ts';

function browser(t, navigate = assert.fail) {
	const controller = new AbortController();
	const popup = { closed: false, close: t.mock.fn(), location: { assign: navigate } };
	const open = t.mock.fn(() => popup);
	const action = { signal: controller.signal, baseURL: '/alternate/provider/', onComplete: t.mock.fn() };
	const channels = [];
	class Channel extends EventTarget {
		constructor(name) {
			super();
			this.name = name;
			this.close = t.mock.fn();
			channels.push(this);
		}

		postMessage = t.mock.fn();

		emit(data) {
			this.dispatchEvent(new MessageEvent('message', { data }));
		}
	}
	for (const [key, value] of Object.entries({
		location: new URL('https://nexus.example'),
		window: { open },
		BroadcastChannel: Channel,
	})) {
		const previous = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { configurable: true, value });
		t.after(() => {
			if (previous) Object.defineProperty(globalThis, key, previous);
			else delete globalThis[key];
		});
	}
	return { controller, action, channels, open };
}

test('a login uses the contributed same-origin base and accepts a single matching popup result', async (t) => {
	const { action, channels } = browser(t, () => {
		channels[0].emit({ error: 'OIDC_ACCOUNT_BOUND' });
		channels[0].emit({ error: null });
		channels[0].emit({ error: 'OIDC_OPERATION_FAILED' });
	});
	t.mock.method(globalThis, 'fetch', async (url, options) => {
		assert.equal(url.href, 'https://nexus.example/alternate/provider/start');
		assert.equal(options.mode, 'same-origin');
		assert.equal(options.redirect, 'error');
		return Response.json({ authorizationUrl: 'https://issuer.example/authorize?state=fixture' });
	});
	await signInWithOidc(action);
	assert.equal(channels[0].name, channels[1].name);
	assert.equal(action.onComplete.mock.callCount(), 1);
	assert.equal(channels[1].postMessage.mock.calls[0].arguments[0], 'received');
	for (const channel of channels) assert.equal(channel.close.mock.callCount(), 1);
});

test('login refuses invalid bases or duplicate state and never completes after cancellation', async (t) => {
	const { controller, action, open, channels } = browser(t);
	const fetch = t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
		assert.equal(url.href, 'https://nexus.example/alternate/provider/finish');
		controller.abort();
		signal.throwIfAborted();
	});
	for (const baseURL of [
		'https://other.example/login/',
		'https://test@nexus.example/login/',
		'/invalid',
		'/invalid/?',
		'/invalid/#',
	]) {
		await assert.rejects(signInWithOidc({ ...action, baseURL }), /OIDC_LOGIN_FAILED/);
	}
	await assert.rejects(resumeOidcSignIn(action, '?state=one&state=two'), /OIDC_LOGIN_FAILED/);
	assert.equal(fetch.mock.callCount(), 0);
	assert.equal(open.mock.callCount(), 0);
	await assert.rejects(resumeOidcSignIn(action, '?state=fixture'), { name: 'AbortError' });
	assert.equal(action.onComplete.mock.callCount(), 0);
	assert.equal(channels.length, 0);
});

test('only declared OIDC failures become diagnostic codes', () => {
	assert.equal(oidcFailureCode(new Error('OIDC_CONFIGURATION_CHANGED')), 'OIDC_OPERATION_FAILED');
	assert.equal(oidcFailureCode(new PluginHttpError(409, 'OIDC_CONFIGURATION_CHANGED')), 'OIDC_CONFIGURATION_CHANGED');
	assert.equal(oidcFailureCode(new PluginHttpError(409, 'OIDC_ACCOUNT_BOUND')), 'OIDC_OPERATION_FAILED');
});
