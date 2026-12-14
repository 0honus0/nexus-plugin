import {
	HttpProblemSchema,
	PluginHttpError,
	type AuthLoginActionApi,
	type PluginContextApi,
	type PluginHttpClientApi,
	type PluginWindowApi,
} from 'nexus-terminal/browser';
import { z } from 'zod';
import { waitForSharedRead } from '../../../../shared/browser/async/wait-for-shared-read.mjs';
import {
	EmptySchema,
	OidcAuthorizationSchema,
	OidcBindingAuthorizationSchema,
	OidcFinishSchema,
	OidcOriginSchema,
	OidcStatusSchema,
	oidcCallbackPath,
	oidcFlowLifetime,
	type OidcBindingInput,
} from '../shared/oidc-http-types.js';

const ErrorSchema = HttpProblemSchema.pick({ code: true });

const OidcFailureSchema = z.enum([
	'OIDC_OPERATION_FAILED',
	'OIDC_REQUEST_TIMEOUT',
	'OIDC_SECRET_REQUIRED',
	'OIDC_SECRET_UNAVAILABLE',
	'OIDC_DISCOVERY_FAILED',
	'OIDC_ORIGIN_MISMATCH',
	'OIDC_CONFIGURATION_CHANGED',
	'OIDC_BUSY',
	'OIDC_LOGIN_FAILED',
	'OIDC_BINDING_FAILED',
	'OIDC_AUTHORIZATION_EXPIRED',
	'OIDC_WINDOW_BLOCKED',
	'OIDC_WINDOW_CLOSED',
]);

class OidcFailure extends Error {
	constructor(readonly code: z.infer<typeof OidcFailureSchema>) {
		super(code);
	}
}

const LoginResultSchema = z.strictObject({ error: OidcFailureSchema.nullable() });

const pendingAuthorizationKey = 'nexus.oidc.authorization';

// A provider or reverse proxy may stop responding. Keep the UI's wait bounded
// independently of the server's OIDC discovery/token-exchange timeout.
export async function withOidcDeadline<T>(
	signal: AbortSignal,
	operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const deadline = new AbortController();
	const active = AbortSignal.any([signal, deadline.signal]);
	const timer = setTimeout(() => deadline.abort(new OidcFailure('OIDC_REQUEST_TIMEOUT')), 30_000);
	try {
		active.throwIfAborted();
		const result = await waitForSharedRead(operation(active), active);
		active.throwIfAborted();
		return result;
	} catch (cause) {
		if (signal.aborted) signal.throwIfAborted();
		if (deadline.signal.aborted) deadline.signal.throwIfAborted();
		throw cause;
	} finally {
		clearTimeout(timer);
	}
}

export function requestOidcConfiguration(
	http: PluginHttpClientApi,
	...[method, signal, revision]: ['GET', AbortSignal] | ['DELETE', AbortSignal, string]
) {
	const query = method === 'GET' ? '' : '?expectedRevision=' + encodeURIComponent(revision);
	return withOidcDeadline(signal, (active) =>
		http.json('/configuration' + query, OidcStatusSchema, { method, signal: active }),
	);
}

function postLogin<Schema extends z.ZodType>(url: URL, output: Schema, body: unknown, signal: AbortSignal) {
	return withOidcDeadline(signal, async (active) => {
		const response = await fetch(url, {
			method: 'POST',
			signal: active,
			credentials: 'same-origin',
			mode: 'same-origin',
			redirect: 'error',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});
		if (!response.ok) {
			const error = ErrorSchema.safeParse(await response.json().catch(() => undefined));
			throw new PluginHttpError(response.status, error.data?.code ?? 'OIDC_LOGIN_FAILED');
		}
		return output.parse(await response.json());
	});
}

function readState(params: URLSearchParams) {
	const states = params.getAll('state');
	return states.length === 1 ? states[0] : undefined;
}

function loginBaseURL(baseURL: string) {
	const origin = location.origin;
	const base = URL.parse(baseURL, origin);
	if (!base || base.href !== origin + base.pathname || !base.pathname.endsWith('/') || base.pathname === '/')
		throw new OidcFailure('OIDC_LOGIN_FAILED');
	return base;
}

function callbackChannel(state: string) {
	return `nexus.oidc.authorization.${state}`;
}

async function waitForPopupCallback<Result>(
	popup: Window,
	authorizationUrl: string,
	signal: AbortSignal,
	purpose: 'login' | 'binding',
	parse: (data: unknown, state: string) => Result | undefined,
	onNavigate: () => void,
	bindingWait?: (waiting: boolean) => void,
) {
	const state = readState(new URL(authorizationUrl).searchParams);
	if (!state) throw new OidcFailure('OIDC_OPERATION_FAILED');
	const channel = new BroadcastChannel(callbackChannel(state));
	const deadline = new AbortController();
	const listeners = new AbortController();
	const active = AbortSignal.any([signal, deadline.signal]);
	const timer = setTimeout(() => deadline.abort(new OidcFailure('OIDC_AUTHORIZATION_EXPIRED')), oidcFlowLifetime);
	let waiting = false;
	let closedOnReturn = false;
	const closeCheck = setInterval(() => {
		// A provider's COOP policy can make its window appear closed while it is still in use.
		const closed = popup.closed && document.hasFocus();
		if (closed && closedOnReturn) deadline.abort(new OidcFailure('OIDC_WINDOW_CLOSED'));
		closedOnReturn = closed;
	}, 500);
	try {
		active.throwIfAborted();
		const result = await new Promise<Result>((resolve, reject) => {
			active.addEventListener('abort', () => reject(active.reason), { once: true, signal: listeners.signal });
			channel.addEventListener(
				'message',
				({ data }) => {
					const result = parse(data, state);
					if (result === undefined) return;
					resolve(result);
				},
				{ signal: listeners.signal },
			);
			if (purpose === 'binding') popup.sessionStorage.setItem(pendingAuthorizationKey, state);
			try {
				popup.location.assign(authorizationUrl);
			} catch (cause) {
				if (purpose === 'binding') popup.sessionStorage.removeItem(pendingAuthorizationKey);
				throw cause;
			}
			waiting = true;
			onNavigate();
			bindingWait?.(true);
		});
		return { result, state };
	} finally {
		clearTimeout(timer);
		clearInterval(closeCheck);
		listeners.abort();
		channel.close();
		if (waiting) bindingWait?.(false);
	}
}

async function authorizeInPopup<Authorization extends { authorizationUrl: string }, Result>(
	signal: AbortSignal,
	purpose: 'login' | 'binding',
	start: () => Promise<Authorization>,
	parse: (data: unknown, state: string) => Result | undefined,
	bindingWait?: (waiting: boolean) => void,
) {
	signal.throwIfAborted();
	const popup = window.open('about:blank', '_blank', 'popup,width=520,height=680');
	if (!popup) throw new OidcFailure('OIDC_WINDOW_BLOCKED');
	let navigated = false;
	try {
		popup.opener = null;
		const authorization = await start();
		signal.throwIfAborted();
		if (popup.closed) throw new OidcFailure('OIDC_WINDOW_CLOSED');
		const { result, state } = await waitForPopupCallback(
			popup,
			authorization.authorizationUrl,
			signal,
			purpose,
			parse,
			() => (navigated = true),
			bindingWait,
		);
		signal.throwIfAborted();
		return { authorization, callback: result, state };
	} finally {
		// A sign-in callback can still complete after the original document is replaced.
		if ((!navigated || purpose === 'binding') && !popup.closed) popup.close();
	}
}

export async function signInWithOidc({ baseURL, signal, onComplete }: AuthLoginActionApi) {
	const origin = location.origin;
	if (!OidcOriginSchema.safeParse(origin).success) throw new OidcFailure('OIDC_ORIGIN_MISMATCH');
	const base = loginBaseURL(baseURL);
	const { callback, state } = await authorizeInPopup(
		signal,
		'login',
		() => postLogin(new URL('start', base), OidcAuthorizationSchema, { origin }, signal),
		(data) => LoginResultSchema.safeParse(data).data,
	);
	signal.throwIfAborted();
	if (!callback.error) await onComplete();
	signal.throwIfAborted();
	const channel = new BroadcastChannel(callbackChannel(state));
	try {
		channel.postMessage('received');
	} finally {
		channel.close();
	}
	if (callback.error) throw new OidcFailure(callback.error);
}

async function announceLoginResult(state: string, error: string | null, signal: AbortSignal) {
	const channel = new BroadcastChannel(callbackChannel(state));
	const wait = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
	try {
		wait.throwIfAborted();
		await new Promise<void>((resolve) => {
			wait.addEventListener('abort', () => resolve(), { once: true });
			channel.addEventListener(
				'message',
				({ data }) => {
					if (data !== 'received') return;
					resolve();
					window.close();
				},
				{ signal: wait },
			);
			channel.postMessage({ error });
		});
	} finally {
		channel.close();
	}
}

export async function resumeOidcSignIn({ baseURL, signal, onComplete }: AuthLoginActionApi, query: string) {
	signal.throwIfAborted();
	const callback = OidcFinishSchema.parse({ query });
	const state = readState(new URLSearchParams(query));
	if (!state) throw new OidcFailure('OIDC_LOGIN_FAILED');
	const base = loginBaseURL(baseURL);
	let failure: { cause: unknown } | undefined;
	try {
		await postLogin(new URL('finish', base), EmptySchema, { ...callback, challengeId: state }, signal);
	} catch (cause) {
		failure = { cause };
	}
	signal.throwIfAborted();
	// The callback owns completion. The original page may already have been reloaded or discarded.
	await announceLoginResult(state, failure ? oidcFailureCode(failure.cause) : null, signal).catch(() => undefined);
	signal.throwIfAborted();
	if (failure) throw failure.cause;
	await onComplete();
}

export async function bindOidcAccount(
	context: PluginContextApi,
	view: PluginWindowApi,
	input: OidcBindingInput,
	revision: string,
	signal: AbortSignal,
	setWaitingForProvider: (waiting: boolean) => void,
) {
	if (input.origin !== location.origin) throw new OidcFailure('OIDC_ORIGIN_MISMATCH');
	const { authorization, callback } = await authorizeInPopup(
		signal,
		'binding',
		() =>
			withOidcDeadline(signal, (active) =>
				context.app.http.json(
					'/binding/start?expectedRevision=' + encodeURIComponent(revision),
					OidcBindingAuthorizationSchema,
					{
						method: 'POST',
						signal: active,
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(input),
					},
				),
			),
		(data, state) => {
			const parsed = OidcFinishSchema.safeParse(data);
			if (parsed.success && readState(new URLSearchParams(parsed.data.query)) === state) return parsed.data;
		},
		setWaitingForProvider,
	);
	return context.app.tasks.run(
		(taskSignal) =>
			withOidcDeadline(AbortSignal.any([signal, taskSignal]), (active) =>
				context.app.http.json(
					'/binding/finish?expectedRevision=' + encodeURIComponent(revision),
					OidcStatusSchema,
					{
						method: 'POST',
						signal: active,
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ transaction: authorization.transaction, ...callback }),
					},
				),
			),
		{ view },
	);
}

export function finishOidcPopupCallback(context: PluginContextApi) {
	if (location.pathname !== oidcCallbackPath || !location.search) return;
	try {
		const state = sessionStorage.getItem(pendingAuthorizationKey);
		if (!state) return;
		sessionStorage.removeItem(pendingAuthorizationKey);
		const callback = OidcFinishSchema.safeParse({ query: location.search });
		history.replaceState(history.state, '', oidcCallbackPath);
		context.signal.throwIfAborted();
		if (!callback.success || readState(new URLSearchParams(callback.data.query)) !== state)
			throw new OidcFailure('OIDC_OPERATION_FAILED');
		const channel = new BroadcastChannel(callbackChannel(state));
		try {
			channel.postMessage(callback.data);
		} finally {
			channel.close();
		}
		window.close();
	} catch (cause) {
		reportOidcFailure(context, cause);
	}
}

export function oidcFailureCode(cause: unknown) {
	if (cause instanceof OidcFailure) return cause.code;
	if (cause instanceof PluginHttpError)
		return OidcFailureSchema.safeParse(cause.code).data ?? 'OIDC_OPERATION_FAILED';
	return 'OIDC_OPERATION_FAILED';
}

export function reportOidcFailure(context: PluginContextApi, cause: unknown, signal = context.signal) {
	if (signal.aborted || context.signal.aborted) return;
	context.app.log.report({ level: 'warn', code: oidcFailureCode(cause), userVisible: true });
}
