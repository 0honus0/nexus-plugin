import { afterEach, expect, it, vi } from 'vitest';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { registerPasskey, signInWithPasskey } from '../src/browser/passkey-client-api.js';

afterEach(() => vi.unstubAllGlobals());

it('cancels only the WebAuthn prompt owned by the closing view', async () => {
	const firstView = new AbortController();
	const secondView = new AbortController();
	const openedFirst = Promise.withResolvers<AbortSignal>();
	const openedSecond = Promise.withResolvers<AbortSignal>();
	const json = vi.fn(async () => ({
		transaction: '00000000-0000-4000-8000-000000000001',
		options: { challenge: 'AA', user: { id: 'AA', name: 'owner', displayName: 'Owner' } },
	}));
	const context = { app: { http: { json } } } as unknown as PluginContextApi;

	function untilCancelled(signal: AbortSignal): Promise<never> {
		return new Promise((_, reject) => {
			if (signal.aborted) reject(signal.reason);
			else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
		});
	}

	const create = vi
		.fn<(options: { signal: AbortSignal }) => Promise<never>>()
		.mockImplementationOnce(({ signal }) => {
			openedFirst.resolve(signal);
			return untilCancelled(signal);
		})
		.mockImplementationOnce(({ signal }) => {
			firstView.abort();
			openedSecond.resolve(signal);
			return untilCancelled(signal);
		});
	vi.stubGlobal('isSecureContext', true);
	vi.stubGlobal('location', new URL('https://nexus.example'));
	vi.stubGlobal('PublicKeyCredential', class {});
	vi.stubGlobal('navigator', { credentials: { create } });

	const first = registerPasskey(context, firstView.signal).catch((cause: unknown) => cause);
	const firstPrompt = await openedFirst.promise;
	const second = registerPasskey(context, secondView.signal).catch((cause: unknown) => cause);
	try {
		const secondPrompt = await openedSecond.promise;
		expect(firstPrompt.aborted).toBe(true);
		expect(secondPrompt.aborted).toBe(false);
		secondView.abort();
		expect(secondPrompt.aborted).toBe(true);
		expect(json).toHaveBeenCalledTimes(2);
	} finally {
		firstView.abort();
		secondView.abort();
		await Promise.all([first, second]);
	}
});

it('ignores verification that finishes after the login action is cancelled', async () => {
	const view = new AbortController();
	const verifying = Promise.withResolvers<void>();
	const verified = Promise.withResolvers<object>();
	const onComplete = vi.fn(async () => {});
	const data = Uint8Array.of(0).buffer;
	vi.stubGlobal('isSecureContext', true);
	vi.stubGlobal('location', new URL('https://nexus.example'));
	vi.stubGlobal('PublicKeyCredential', class {});
	vi.stubGlobal('navigator', {
		credentials: {
			get: async () => ({
				id: 'AA',
				rawId: data,
				type: 'public-key',
				response: { authenticatorData: data, clientDataJSON: data, signature: data },

				getClientExtensionResults: () => ({}),
			}),
		},
	});
	vi.stubGlobal(
		'fetch',
		vi
			.fn()
			.mockResolvedValueOnce(Response.json({ options: { challenge: 'AA' } }))
			.mockResolvedValueOnce({
				ok: true,

				json() {
					verifying.resolve();
					return verified.promise;
				},
			}),
	);
	const login = signInWithPasskey({ baseURL: '/auth/passkey/', signal: view.signal, onComplete });
	const result = login.catch((cause: unknown) => cause);
	await Promise.race([verifying.promise, login]);
	view.abort();
	verified.resolve({});
	expect(await result).toBe(view.signal.reason);
	expect(onComplete).not.toHaveBeenCalled();
});
