import { afterEach, expect, it, vi } from 'vitest';
import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
import {
	bindOidcAccount,
	finishOidcPopupCallback,
	resumeOidcSignIn,
	signInWithOidc,
	withOidcDeadline,
} from '../src/browser/oidc-client-api';
import { OidcBindingInputSchema, oidcCallbackPath, type OidcBindingInput } from '../src/shared/oidc-http-types';

const key = 'nexus.oidc.authorization';
const transaction = '00000000-0000-4000-8000-000000000001';
const authorizationUrl = 'https://provider.example/authorize?state=fixture';
const query = '?state=fixture&code=authorized';
const basePath = '/api/auth/plugins/b2lkYw/oidc/';
const input: OidcBindingInput = {
	issuer: 'https://provider.example',
	origin: 'https://nexus.example',
	clientId: 'fixture',
	authMethod: 'none',
};

class TestPopupChannel extends EventTarget {
	readonly postMessage = vi.fn();
	readonly close = vi.fn();

	constructor(readonly name: string) {
		super();
	}
}

function fixture(callbackQuery?: string) {
	const values = new Map<string, string>();
	const assign = vi.fn();
	const replaceState = vi.fn();
	const report = vi.fn();
	const json = vi.fn();
	const fetch = vi.fn();
	const channels: TestPopupChannel[] = [];
	const popup = {
		opener: {},
		closed: false,
		close: vi.fn(),
		location: { assign: vi.fn() },
		sessionStorage: { setItem: vi.fn(), removeItem: vi.fn() },
	};
	const open = vi.fn().mockReturnValue(popup);
	const close = vi.fn();
	const hasFocus = vi.fn().mockReturnValue(true);
	const controller = new AbortController();
	const view = { signal: controller.signal } as PluginWindowApi;
	const run = vi.fn((action: (signal: AbortSignal) => unknown) => action(controller.signal));
	const route = {
		origin: input.origin,
		pathname: callbackQuery === undefined ? '/' : oidcCallbackPath,
		search: callbackQuery ?? '',
		assign,
	};
	vi.stubGlobal('location', route);
	vi.stubGlobal('history', { state: null, replaceState });
	vi.stubGlobal('fetch', fetch);
	vi.stubGlobal('window', { open, close });
	vi.stubGlobal('document', { hasFocus });
	vi.stubGlobal(
		'BroadcastChannel',
		class extends TestPopupChannel {
			constructor(name: string) {
				super(name);
				channels.push(this);
			}
		},
	);
	vi.stubGlobal('sessionStorage', {
		getItem: (key: string) => values.get(key) ?? null,

		setItem: (key: string, value: string) => values.set(key, value),

		removeItem: (key: string) => values.delete(key),
	});
	const context = {
		signal: controller.signal,
		app: { http: { json }, log: { report }, tasks: { run } },
	} as unknown as PluginContextApi;
	return {
		context,
		view,
		run,
		values,
		route,
		assign,
		replaceState,
		report,
		json,
		fetch,
		controller,
		popup,
		open,
		close,
		hasFocus,
		channels,
	};
}

function waiting(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		if (signal.aborted) reject(signal.reason);
		else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
	});
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it.each(['https://provider.example', 'https://provider.example/tenant'])(
	'accepts the discovery URL for %s',
	(issuer) => {
		const discovery = issuer + '/.well-known/openid-configuration';
		expect(OidcBindingInputSchema.parse({ ...input, issuer: discovery }).issuer).toBe(issuer);
		expect(OidcBindingInputSchema.safeParse({ ...input, issuer: discovery + '?preview=1' }).success).toBe(false);
	},
);

it('times out an unanswered request and frees the timer', async () => {
	vi.useFakeTimers();
	const request = withOidcDeadline(new AbortController().signal, waiting);
	const result = expect(request).rejects.toThrow('OIDC_REQUEST_TIMEOUT');
	await vi.advanceTimersByTimeAsync(30000);
	await result;
	expect(vi.getTimerCount()).toBe(0);
});

it('stops waiting for a binding response at the deadline even if the request settles later', async () => {
	vi.useFakeTimers();
	const f = fixture();
	const response = Promise.withResolvers<{ transaction: string; authorizationUrl: string }>();
	const status = vi.fn();
	f.json.mockReturnValueOnce(response.promise);
	let failure: unknown;
	const flow = bindOidcAccount(f.context, f.view, input, f.controller.signal, status).catch((cause: unknown) => {
		failure = cause;
	});
	try {
		await vi.advanceTimersByTimeAsync(30_000);
		expect(failure).toMatchObject({ message: 'OIDC_REQUEST_TIMEOUT' });
		expect(f.popup.close).toHaveBeenCalledOnce();
	} finally {
		response.resolve({ transaction, authorizationUrl });
		await flow;
	}
	expect(f.popup.location.assign).not.toHaveBeenCalled();
	expect(status).not.toHaveBeenCalled();
	expect(f.channels).toEqual([]);
	expect(vi.getTimerCount()).toBe(0);
});

it('cancels a pending binding without a later redirect or stale transaction', async () => {
	const f = fixture();
	const pending = Promise.withResolvers<{ authorizationUrl: string; transaction: string }>();
	f.json.mockReturnValueOnce(pending.promise);
	const request = bindOidcAccount(f.context, f.view, input, f.controller.signal, vi.fn());
	expect(f.open).toHaveBeenCalledExactlyOnceWith('about:blank', '_blank', 'popup,width=520,height=680');
	const result = expect(request).rejects.toMatchObject({ name: 'AbortError' });
	f.controller.abort();
	pending.resolve({ authorizationUrl, transaction });
	await result;
	expect(f.popup.location.assign).not.toHaveBeenCalled();
	expect(f.popup.sessionStorage.setItem).not.toHaveBeenCalled();
	expect(f.popup.close).toHaveBeenCalledOnce();
});

it('keeps the current page during binding and accepts a matching result after retry', async () => {
	const f = fixture();
	const saved = { config: { ...input, subject: 'owner' }, callbackPath: oidcCallbackPath };
	f.json
		.mockRejectedValueOnce(new Error('OIDC_DISCOVERY_FAILED'))
		.mockResolvedValueOnce({ authorizationUrl, transaction })
		.mockResolvedValueOnce(saved);
	await expect(bindOidcAccount(f.context, f.view, input, f.controller.signal, vi.fn())).rejects.toThrow(
		'OIDC_DISCOVERY_FAILED',
	);
	expect(f.popup.location.assign).not.toHaveBeenCalled();
	expect(f.popup.close).toHaveBeenCalledOnce();

	const started = Promise.withResolvers<void>();
	const waiting = vi.fn((waiting: boolean) => {
		if (waiting) started.resolve();
	});
	const binding = bindOidcAccount(f.context, f.view, input, f.controller.signal, waiting);
	await started.promise;
	expect(f.popup.opener).toBeNull();
	expect(f.popup.location.assign).toHaveBeenCalledExactlyOnceWith(authorizationUrl);
	expect(f.popup.sessionStorage.setItem).toHaveBeenCalledExactlyOnceWith(key, 'fixture');
	expect(f.assign).not.toHaveBeenCalled();
	expect(f.values.has(key)).toBe(false);
	const [channel] = f.channels;
	channel!.dispatchEvent(new MessageEvent('message', { data: { query: '?state=stale&code=old' } }));
	channel!.dispatchEvent(new MessageEvent('message', { data: { query } }));
	await expect(binding).resolves.toEqual(saved);
	expect(f.run).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { view: f.view });
	expect(waiting.mock.calls).toEqual([[true], [false]]);
	expect(f.json).toHaveBeenNthCalledWith(
		3,
		'/binding/finish',
		expect.anything(),
		expect.objectContaining({ method: 'POST', body: JSON.stringify({ transaction, query }) }),
	);
	expect(channel!.close).toHaveBeenCalledOnce();
});

it('preserves the current window and skips discovery when the popup is blocked', async () => {
	const f = fixture();
	f.open.mockReturnValueOnce(null);
	await expect(bindOidcAccount(f.context, f.view, input, f.controller.signal, vi.fn())).rejects.toThrow(
		'OIDC_WINDOW_BLOCKED',
	);
	expect(f.assign).not.toHaveBeenCalled();
	expect(f.json).not.toHaveBeenCalled();
});

it('cleans the transaction if redirect fails', async () => {
	const f = fixture();
	f.json.mockResolvedValueOnce({ authorizationUrl, transaction });
	f.popup.location.assign.mockImplementationOnce(() => {
		throw new Error('navigation failed');
	});
	await expect(bindOidcAccount(f.context, f.view, input, f.controller.signal, vi.fn())).rejects.toThrow(
		'navigation failed',
	);
	expect(f.popup.sessionStorage.removeItem).toHaveBeenCalledExactlyOnceWith(key);
	expect(f.popup.close).toHaveBeenCalledOnce();
});

it('relays a denied callback to the original form and closes the popup', () => {
	const denied = '?error=access_denied&state=fixture';
	const f = fixture(denied);
	f.values.set(key, 'fixture');
	finishOidcPopupCallback(f.context);
	expect(f.replaceState).toHaveBeenCalledWith(null, '', oidcCallbackPath);
	expect(f.values.has(key)).toBe(false);
	expect(f.channels[0]?.name).toBe('nexus.oidc.authorization.fixture');
	expect(f.channels[0]?.postMessage).toHaveBeenCalledExactlyOnceWith({ query: denied });
	expect(f.channels[0]?.close).toHaveBeenCalledOnce();
	expect(f.close).toHaveBeenCalledOnce();
	expect(f.json).not.toHaveBeenCalled();
});

it('clears the popup and timeout when the binding response stalls', async () => {
	vi.useFakeTimers();
	const f = fixture();
	const started = Promise.withResolvers<void>();
	f.json
		.mockResolvedValueOnce({ authorizationUrl, transaction })
		.mockImplementationOnce((_path, _schema, options: { signal: AbortSignal }) => waiting(options.signal));
	const binding = bindOidcAccount(f.context, f.view, input, f.controller.signal, (waiting) => {
		if (waiting) started.resolve();
	});
	const result = expect(binding).rejects.toThrow('OIDC_REQUEST_TIMEOUT');
	await started.promise;
	f.channels[0]!.dispatchEvent(new MessageEvent('message', { data: { query } }));
	await vi.advanceTimersByTimeAsync(30000);
	await result;
	expect(f.popup.close).toHaveBeenCalledOnce();
	expect(f.channels[0]?.close).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

it.each(['?state=stale&code=old', '?state=fixture&state=duplicate&code=old'])(
	'keeps the active transaction when the callback state does not match (%s)',
	(staleQuery) => {
		const f = fixture(staleQuery);
		f.values.set(key, 'fixture');
		finishOidcPopupCallback(f.context);
		expect(f.replaceState).toHaveBeenCalledExactlyOnceWith(null, '', oidcCallbackPath);
		expect(f.values.get(key)).toBe('fixture');
		expect(f.json).not.toHaveBeenCalled();
		expect(f.fetch).not.toHaveBeenCalled();

		f.route.search = query;
		finishOidcPopupCallback(f.context);
		expect(f.values.has(key)).toBe(false);
		expect(f.channels[0]?.postMessage).toHaveBeenCalledExactlyOnceWith({ query });
		expect(f.close).toHaveBeenCalledOnce();
		expect(f.json).not.toHaveBeenCalled();
	},
);

it('refreshes the original document when the popup completes sign-in', async () => {
	const f = fixture();
	f.fetch.mockResolvedValueOnce(Response.json({ authorizationUrl }));
	const action = { baseURL: basePath, signal: f.controller.signal, onComplete: vi.fn() };
	const started = Promise.withResolvers<void>();
	f.popup.location.assign.mockImplementationOnce(() => started.resolve());
	const login = signInWithOidc(action);
	expect(f.open).toHaveBeenCalledExactlyOnceWith('about:blank', '_blank', 'popup,width=520,height=680');
	await started.promise;
	expect(f.popup.location.assign).toHaveBeenCalledExactlyOnceWith(authorizationUrl);
	expect(f.assign).not.toHaveBeenCalled();
	expect(f.fetch).toHaveBeenNthCalledWith(
		1,
		new URL(basePath + 'start', input.origin),
		expect.objectContaining({ method: 'POST', body: JSON.stringify({ origin: input.origin }) }),
	);
	expect(f.popup.sessionStorage.setItem).not.toHaveBeenCalled();
	expect(action.onComplete).not.toHaveBeenCalled();

	f.channels[0]!.dispatchEvent(new MessageEvent('message', { data: { error: null } }));
	await login;
	expect(f.json).not.toHaveBeenCalled();
	expect(f.replaceState).not.toHaveBeenCalled();
	expect(f.fetch).toHaveBeenCalledOnce();
	expect(f.channels[1]?.postMessage).toHaveBeenCalledExactlyOnceWith('received');
	expect(action.onComplete).toHaveBeenCalledOnce();
	expect(f.popup.close).not.toHaveBeenCalled();
	expect(f.report).not.toHaveBeenCalled();
});

it('lets the callback stay open when the original document cannot confirm the new session', async () => {
	const f = fixture();
	f.fetch.mockResolvedValueOnce(Response.json({ authorizationUrl }));
	const action = {
		baseURL: basePath,
		signal: f.controller.signal,
		onComplete: vi.fn().mockRejectedValueOnce(new Error('session check unavailable')),
	};
	const started = Promise.withResolvers<void>();
	f.popup.location.assign.mockImplementationOnce(() => started.resolve());
	const result = expect(signInWithOidc(action)).rejects.toThrow('session check unavailable');
	await started.promise;
	f.channels[0]!.dispatchEvent(new MessageEvent('message', { data: { error: null } }));
	await result;
	expect(f.channels).toHaveLength(1);
	expect(f.channels[0]?.postMessage).not.toHaveBeenCalled();
	expect(f.popup.close).not.toHaveBeenCalled();
});

it('completes the login in the callback even when the original document is gone', async () => {
	const f = fixture(query);
	f.fetch.mockResolvedValueOnce(Response.json({}));
	const action = { baseURL: basePath, signal: f.controller.signal, onComplete: vi.fn() };
	await resumeOidcSignIn(action, query);
	expect(f.fetch).toHaveBeenCalledExactlyOnceWith(
		new URL(basePath + 'finish', input.origin),
		expect.objectContaining({ method: 'POST', credentials: 'same-origin', body: JSON.stringify({ query }) }),
	);
	expect(f.channels[0]?.postMessage).toHaveBeenCalledExactlyOnceWith({ error: null });
	expect(action.onComplete).toHaveBeenCalledOnce();
	expect(f.close).not.toHaveBeenCalled();
});

it('ends a pending login after returning to the original page with the popup closed', async () => {
	vi.useFakeTimers();
	const f = fixture();
	f.fetch.mockResolvedValueOnce(Response.json({ authorizationUrl }));
	const action = { baseURL: basePath, signal: f.controller.signal, onComplete: vi.fn() };
	const started = Promise.withResolvers<void>();
	f.popup.location.assign.mockImplementationOnce(() => started.resolve());
	const result = expect(signInWithOidc(action)).rejects.toThrow('OIDC_WINDOW_CLOSED');
	await started.promise;
	f.popup.closed = true;
	f.hasFocus.mockReturnValue(false);
	await vi.advanceTimersByTimeAsync(1000);
	expect(f.channels[0]?.close).not.toHaveBeenCalled();

	f.hasFocus.mockReturnValue(true);
	await vi.advanceTimersByTimeAsync(1000);
	await result;
	expect(f.fetch).toHaveBeenCalledOnce();
	expect(action.onComplete).not.toHaveBeenCalled();
	expect(f.channels[0]?.close).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

it('rejects a cross-origin login path before opening a popup', async () => {
	const f = fixture();
	const action = { baseURL: '//other.example/', signal: f.controller.signal, onComplete: vi.fn() };
	await expect(signInWithOidc(action)).rejects.toThrow('OIDC_LOGIN_FAILED');
	expect(f.open).not.toHaveBeenCalled();
	expect(f.fetch).not.toHaveBeenCalled();
	expect(action.onComplete).not.toHaveBeenCalled();
});
