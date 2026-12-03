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

const PendingAuthorizationSchema = z.strictObject({
	state: z.string().min(1),
	flow: z.discriminatedUnion('purpose', [
		z.strictObject({ purpose: z.literal('login') }),
		z.strictObject({
			purpose: z.literal('binding'),
			transaction: OidcBindingAuthorizationSchema.shape.transaction,
		}),
	]),
});

type PendingAuthorization = z.output<typeof PendingAuthorizationSchema>;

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

function readPendingAuthorization() {
	const stored = sessionStorage.getItem(pendingAuthorizationKey);
	if (stored !== null) {
		try {
			return PendingAuthorizationSchema.safeParse(JSON.parse(stored)).data;
		} catch {
			return undefined;
		}
	}
}

function consumeCallback(pending: PendingAuthorization, query: string) {
	const input = OidcFinishSchema.safeParse({ query });
	if (!input.success || readState(new URLSearchParams(query)) !== pending.state)
		throw new Error(pending.flow.purpose === 'login' ? 'OIDC_LOGIN_FAILED' : 'OIDC_BINDING_FAILED');
	sessionStorage.removeItem(pendingAuthorizationKey);
	return input.data;
}

function redirectToProvider(
	authorizationUrl: string,
	flow: PendingAuthorization['flow'],
	target: Pick<Window, 'location' | 'sessionStorage'>,
) {
	const state = readState(new URL(authorizationUrl).searchParams);
	if (!state) throw new Error(flow.purpose === 'login' ? 'OIDC_LOGIN_FAILED' : 'OIDC_BINDING_FAILED');
	target.sessionStorage.setItem(pendingAuthorizationKey, JSON.stringify({ state, flow }));
	try {
		target.location.assign(authorizationUrl);
	} catch (cause) {
		target.sessionStorage.removeItem(pendingAuthorizationKey);
		throw cause;
	}
	return state;
}

function bindingChannelName(transaction: string) {
	return `nexus.oidc.binding.${transaction}`;
}

async function waitForBindingCallback(channel: BroadcastChannel, state: string, signal: AbortSignal) {
	const deadline = new AbortController();
	const listeners = new AbortController();
	const active = AbortSignal.any([signal, deadline.signal]);
	const timer = setTimeout(() => deadline.abort(new Error('OIDC_BINDING_EXPIRED')), oidcFlowLifetime);
	try {
		active.throwIfAborted();
		return await new Promise<string>((resolve, reject) => {
			active.addEventListener('abort', () => reject(active.reason), { once: true, signal: listeners.signal });
			channel.addEventListener(
				'message',
				({ data }) => {
					const parsed = OidcFinishSchema.safeParse(data);
					if (parsed.success && readState(new URLSearchParams(parsed.data.query)) === state)
						resolve(parsed.data.query);
				},
				{ signal: listeners.signal },
			);
		});
	} finally {
		clearTimeout(timer);
		listeners.abort();
	}
}

export async function signInWithOidc({ baseURL, signal }: AuthLoginActionApi) {
	const origin = location.origin;
	if (!OidcOriginSchema.safeParse(origin).success) throw new Error('OIDC_ORIGIN_MISMATCH');
	const { authorizationUrl } = await postLogin(
		loginBasePath(baseURL) + 'start',
		OidcAuthorizationSchema,
		{ origin },
		signal,
	);
	signal.throwIfAborted();
	redirectToProvider(authorizationUrl, { purpose: 'login' }, { location, sessionStorage });
}

export async function resumeOidcSignIn({ baseURL, signal, onComplete }: AuthLoginActionApi, query: string) {
	signal.throwIfAborted();
	const path = loginBasePath(baseURL);
	const pending = readPendingAuthorization();
	if (pending?.flow.purpose !== 'login') throw new Error('OIDC_LOGIN_FAILED');
	const input = consumeCallback(pending, query);
	await postLogin(path + 'finish', EmptySchema, input, signal);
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
	signal.throwIfAborted();
	const popup = window.open('about:blank', '_blank', 'popup');
	if (!popup) throw new Error('OIDC_WINDOW_BLOCKED');
	try {
		popup.opener = null;
		const { authorizationUrl, transaction } = await withOidcDeadline(signal, (active) =>
			context.app.http.json('/binding/start', OidcBindingAuthorizationSchema, {
				method: 'POST',
				signal: active,
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(input),
			}),
		);
		signal.throwIfAborted();
		if (popup.closed) throw new Error('OIDC_BINDING_FAILED');
		const channel = new BroadcastChannel(bindingChannelName(transaction));
		try {
			const state = redirectToProvider(authorizationUrl, { purpose: 'binding', transaction }, popup);
			setWaitingForProvider(true);
			const query = await waitForBindingCallback(channel, state, signal);
			signal.throwIfAborted();
			setWaitingForProvider(false);
			return await context.app.tasks.run(
				(taskSignal) =>
					withOidcDeadline(AbortSignal.any([signal, taskSignal]), (active) =>
						context.app.http.json('/binding/finish', OidcStatusSchema, {
							method: 'POST',
							signal: active,
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify({ transaction, query }),
						}),
					),
				{ view },
			);
		} finally {
			channel.close();
		}
	} finally {
		if (!popup.closed) popup.close();
	}
}

export function finishOidcBindingCallback(context: PluginContextApi) {
	if (location.pathname !== oidcCallbackPath) return;
	const query = location.search;
	try {
		const pending = readPendingAuthorization();
		if (pending?.flow.purpose !== 'binding') return;
		history.replaceState(history.state, '', '/');
		context.signal.throwIfAborted();
		const input = consumeCallback(pending, query);
		const channel = new BroadcastChannel(bindingChannelName(pending.flow.transaction));
		try {
			channel.postMessage(input);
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
