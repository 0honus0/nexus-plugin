import {
	HttpProblemSchema,
	PluginHttpError,
	type AuthLoginActionApi,
	type PluginContextApi,
	type PluginWindowApi,
} from 'nexus-terminal/browser';
import { z } from 'zod';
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

const pendingAuthorizationKey = 'nexus.oidc.authorization';

const LoginBasePathSchema = z.string().regex(/^\/api\/auth\/plugins\/[\w-]+\/oidc\/$/u);

// A provider or reverse proxy may stop responding. Keep the UI's wait bounded
// independently of the server's OIDC discovery/token-exchange timeout.
export async function withOidcDeadline<T>(
	signal: AbortSignal,
	operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const deadline = new AbortController();
	const active = AbortSignal.any([signal, deadline.signal]);
	const timer = setTimeout(() => deadline.abort(new Error('OIDC_REQUEST_TIMEOUT')), 30_000);
	try {
		active.throwIfAborted();
		const result = await operation(active);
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

function postLogin<Schema extends z.ZodType>(path: string, output: Schema, body: unknown, signal: AbortSignal) {
	return withOidcDeadline(signal, async (active) => {
		const response = await fetch(new URL(path, location.origin), {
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

function loginBasePath(baseURL: string) {
	const origin = location.origin;
	const base = URL.parse(baseURL, origin);
	if (!base || base.href !== origin + base.pathname || !LoginBasePathSchema.safeParse(base.pathname).success)
		throw new Error('OIDC_LOGIN_FAILED');
	return base.pathname;
}

function callbackChannel(state: string) {
	return `nexus.oidc.authorization.${state}`;
}

async function waitForPopupCallback(
	popup: Window,
	authorizationUrl: string,
	signal: AbortSignal,
	setWaitingForProvider?: (waiting: boolean) => void,
) {
	const state = readState(new URL(authorizationUrl).searchParams);
	if (!state) throw new Error('OIDC_OPERATION_FAILED');
	const channel = new BroadcastChannel(callbackChannel(state));
	const deadline = new AbortController();
	const listeners = new AbortController();
	const active = AbortSignal.any([signal, deadline.signal]);
	const timer = setTimeout(() => deadline.abort(new Error('OIDC_AUTHORIZATION_EXPIRED')), oidcFlowLifetime);
	let waiting = false;
	let closedOnReturn = false;
	const closeCheck = setInterval(() => {
		// A provider's COOP policy can make its window appear closed while it is still in use.
		const closed = popup.closed && document.hasFocus();
		if (closed && closedOnReturn) deadline.abort(new Error('OIDC_WINDOW_CLOSED'));
		closedOnReturn = closed;
	}, 500);
	try {
		active.throwIfAborted();
		return await new Promise<z.output<typeof OidcFinishSchema>>((resolve, reject) => {
			active.addEventListener('abort', () => reject(active.reason), { once: true, signal: listeners.signal });
			channel.addEventListener(
				'message',
				({ data }) => {
					const parsed = OidcFinishSchema.safeParse(data);
					if (parsed.success && readState(new URLSearchParams(parsed.data.query)) === state)
						resolve(parsed.data);
				},
				{ signal: listeners.signal },
			);
			popup.sessionStorage.setItem(pendingAuthorizationKey, state);
			try {
				popup.location.assign(authorizationUrl);
			} catch (cause) {
				popup.sessionStorage.removeItem(pendingAuthorizationKey);
				throw cause;
			}
			waiting = true;
			setWaitingForProvider?.(true);
		});
	} finally {
		clearTimeout(timer);
		clearInterval(closeCheck);
		listeners.abort();
		channel.close();
		if (waiting) setWaitingForProvider?.(false);
	}
}

async function authorizeInPopup<Authorization extends { authorizationUrl: string }>(
	signal: AbortSignal,
	start: () => Promise<Authorization>,
	setWaitingForProvider?: (waiting: boolean) => void,
) {
	signal.throwIfAborted();
	const popup = window.open('about:blank', '_blank', 'popup,width=520,height=680');
	if (!popup) throw new Error('OIDC_WINDOW_BLOCKED');
	try {
		popup.opener = null;
		const authorization = await start();
		signal.throwIfAborted();
		if (popup.closed) throw new Error('OIDC_WINDOW_CLOSED');
		const callback = await waitForPopupCallback(
			popup,
			authorization.authorizationUrl,
			signal,
			setWaitingForProvider,
		);
		signal.throwIfAborted();
		return { authorization, callback };
	} finally {
		if (!popup.closed) popup.close();
	}
}

export async function signInWithOidc({ baseURL, signal, onComplete }: AuthLoginActionApi) {
	const origin = location.origin;
	if (!OidcOriginSchema.safeParse(origin).success) throw new Error('OIDC_ORIGIN_MISMATCH');
	const path = loginBasePath(baseURL);
	const { callback } = await authorizeInPopup(signal, () =>
		postLogin(path + 'start', OidcAuthorizationSchema, { origin }, signal),
	);
	await postLogin(path + 'finish', EmptySchema, callback, signal);
	signal.throwIfAborted();
	await onComplete();
}

export async function bindOidcAccount(
	context: PluginContextApi,
	view: PluginWindowApi,
	input: OidcBindingInput,
	signal: AbortSignal,
	setWaitingForProvider: (waiting: boolean) => void,
) {
	if (input.origin !== location.origin) throw new Error('OIDC_ORIGIN_MISMATCH');
	const { authorization, callback } = await authorizeInPopup(
		signal,
		() =>
			withOidcDeadline(signal, (active) =>
				context.app.http.json('/binding/start', OidcBindingAuthorizationSchema, {
					method: 'POST',
					signal: active,
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(input),
				}),
			),
		setWaitingForProvider,
	);
	return context.app.tasks.run(
		(taskSignal) =>
			withOidcDeadline(AbortSignal.any([signal, taskSignal]), (active) =>
				context.app.http.json('/binding/finish', OidcStatusSchema, {
					method: 'POST',
					signal: active,
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ transaction: authorization.transaction, ...callback }),
				}),
			),
		{ view },
	);
}

export function finishOidcPopupCallback(context: PluginContextApi) {
	if (location.pathname !== oidcCallbackPath || !location.search) return;
	try {
		const state = sessionStorage.getItem(pendingAuthorizationKey);
		if (!state) return;
		const callback = OidcFinishSchema.safeParse({ query: location.search });
		history.replaceState(history.state, '', oidcCallbackPath);
		context.signal.throwIfAborted();
		if (!callback.success || readState(new URLSearchParams(callback.data.query)) !== state)
			throw new Error('OIDC_OPERATION_FAILED');
		sessionStorage.removeItem(pendingAuthorizationKey);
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

export function reportOidcFailure(context: PluginContextApi, cause: unknown, signal = context.signal) {
	if (signal.aborted || context.signal.aborted) return;
	const code =
		cause instanceof Error && /^OIDC_[A-Z_]+$/u.test(cause.message) ? cause.message : 'OIDC_OPERATION_FAILED';
	context.app.log.report({ level: 'warn', code, userVisible: true });
}
