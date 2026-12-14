import {
	browserSupportsWebAuthn,
	startAuthentication,
	startRegistration,
	WebAuthnAbortService,
} from '@simplewebauthn/browser';
import {
	HttpProblemSchema,
	PluginHttpError,
	type AuthLoginActionApi,
	type PluginContextApi,
} from 'nexus-terminal/browser';
import type { z } from 'zod';
import {
	EmptySchema,
	PasskeyAuthenticationOptionsSchema,
	PasskeyOriginSchema,
	PasskeyRegistrationOptionsSchema,
	PasskeySchema,
} from '../shared/passkey-http-types.js';

let cancelActiveCeremony: (() => void) | undefined;

class PasskeyFailure extends Error {
	constructor(
		readonly code: 'PASSKEY_UNAVAILABLE' | 'PASSKEY_LOGIN_FAILED' | 'PASSKEY_REGISTRATION_UNCONFIRMED',
		options?: ErrorOptions,
	) {
		super(code, options);
	}
}

const serverFailures = new Set([
	'PASSKEY_UNAVAILABLE',
	'PASSKEY_CHALLENGE_EXPIRED',
	'PASSKEY_LOGIN_FAILED',
	'PASSKEY_REGISTRATION_FAILED',
	'PASSKEY_ALREADY_REGISTERED',
	'PASSKEY_BUSY',
	'PASSKEY_NOT_FOUND',
]);

export class PasskeyRegistrationUnconfirmed extends PasskeyFailure {
	constructor(cause: Error) {
		super('PASSKEY_REGISTRATION_UNCONFIRMED', { cause });
	}
}

// Give each HTTP exchange its own budget. The authenticator prompt belongs to the action.
export function passkeyRequestSignal(lifetime: AbortSignal): AbortSignal {
	return AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]);
}

export function passkeysSupported(): boolean {
	return isSecureContext && browserSupportsWebAuthn() && PasskeyOriginSchema.safeParse(location.origin).success;
}

async function ceremony<Value>(signal: AbortSignal, run: () => Promise<Value>): Promise<Value> {
	signal.throwIfAborted();

	function cancel(): void {
		if (cancelActiveCeremony === cancel) WebAuthnAbortService.cancelCeremony();
	}

	// SimpleWebAuthn shares its current prompt across calls in the same document.
	cancelActiveCeremony = cancel;
	signal.addEventListener('abort', cancel, { once: true });
	try {
		const pending = run();
		if (signal.aborted) cancel();
		const result = await pending;
		signal.throwIfAborted();
		return result;
	} finally {
		signal.removeEventListener('abort', cancel);
		if (cancelActiveCeremony === cancel) cancelActiveCeremony = undefined;
	}
}

export async function registerPasskey(context: PluginContextApi, signal: AbortSignal) {
	if (!passkeysSupported()) throw new PasskeyFailure('PASSKEY_UNAVAILABLE');
	const { options, transaction } = await context.app.http.json(
		'/passkeys/options',
		PasskeyRegistrationOptionsSchema,
		{
			method: 'POST',
			signal: passkeyRequestSignal(signal),
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ origin: location.origin }),
		},
	);
	const credential = await ceremony(signal, () => startRegistration({ optionsJSON: options }));
	try {
		return await context.app.http.json('/passkeys/verify', PasskeySchema, {
			method: 'POST',
			signal: passkeyRequestSignal(signal),
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ transaction, credential }),
		});
	} catch (cause) {
		signal.throwIfAborted();
		if (cause instanceof TypeError || (cause instanceof DOMException && cause.name === 'TimeoutError'))
			throw new PasskeyRegistrationUnconfirmed(cause);
		throw cause;
	}
}

const ErrorSchema = HttpProblemSchema.pick({ code: true });

async function loginRequest<Schema extends z.ZodType>(
	action: AuthLoginActionApi,
	path: 'options' | 'verify',
	schema: Schema,
	body: object,
): Promise<z.output<Schema>> {
	// The host supplies the public auth namespace separately from the session-only plugin API.
	const signal = passkeyRequestSignal(action.signal);
	signal.throwIfAborted();
	const base = URL.parse(action.baseURL, location.origin);
	if (!base || base.href !== location.origin + base.pathname || !base.pathname.endsWith('/') || base.pathname === '/')
		throw new PasskeyFailure('PASSKEY_LOGIN_FAILED');
	const response = await fetch(new URL(path, base), {
		mode: 'same-origin',
		method: 'POST',
		signal,
		credentials: 'same-origin',
		redirect: 'error',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (!response.ok) {
		const error = ErrorSchema.safeParse(await response.json().catch(() => undefined));
		signal.throwIfAborted();
		throw new PluginHttpError(response.status, error.data?.code ?? 'PASSKEY_LOGIN_FAILED');
	}
	const data: unknown = await response.json();
	signal.throwIfAborted();
	return schema.parse(data);
}

export async function signInWithPasskey(action: AuthLoginActionApi) {
	action.signal.throwIfAborted();
	if (!passkeysSupported()) throw new PasskeyFailure('PASSKEY_UNAVAILABLE');
	const { options } = await loginRequest(action, 'options', PasskeyAuthenticationOptionsSchema, {
		origin: location.origin,
	});
	const credential = await ceremony(action.signal, () => startAuthentication({ optionsJSON: options }));
	await loginRequest(action, 'verify', EmptySchema, { credential });
	action.signal.throwIfAborted();
	await action.onComplete();
}

export function reportPasskeyFailure(context: PluginContextApi, cause: unknown, signal: AbortSignal) {
	if (signal.aborted || context.signal.aborted) return;
	const code =
		cause instanceof Error &&
		(cause.name === 'TimeoutError' ||
			cause.name === 'NotAllowedError' ||
			(cause.cause instanceof DOMException && cause.cause.name === 'NotAllowedError') ||
			('code' in cause && cause.code === 'ERROR_CEREMONY_ABORTED'))
			? 'PASSKEY_CANCELLED'
			: cause instanceof PasskeyFailure || (cause instanceof PluginHttpError && serverFailures.has(cause.code))
				? cause.code
				: 'PASSKEY_OPERATION_FAILED';
	context.app.log.report({ level: 'warn', code, userVisible: true });
}
