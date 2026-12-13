import { z } from 'zod';
import type { PluginHttpClientApi } from 'nexus-terminal/browser';
import {
	DesktopProbeInputSchema,
	DesktopSessionResponseSchema,
	type DesktopSessionInput,
} from '../shared/desktop-session';
import { waitForSharedRead } from '../../../../shared/browser/async/wait-for-shared-read.mjs';

const DesktopModesSchema = z.strictObject({ guacamole: z.boolean() });

export function requestDesktopModes(http: PluginHttpClientApi, lifetime: AbortSignal) {
	return http.json('/modes', DesktopModesSchema, { signal: AbortSignal.any([lifetime, AbortSignal.timeout(5000)]) });
}

export async function requestDesktopSession(
	http: PluginHttpClientApi,
	input: DesktopSessionInput,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const options = { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' } } as const;
	// Keep the short admission reply observable even if this view closes so
	// we can cancel a late probe by its ID. No network probe runs in this call.
	let { result } = await http.json('/sessions', DesktopSessionResponseSchema, {
		...options,
		body: JSON.stringify(input),
		signal: AbortSignal.timeout(5000),
	});
	if (result.kind !== 'pending') {
		signal.throwIfAborted();
		return result;
	}
	const body = JSON.stringify(DesktopProbeInputSchema.parse({ probeId: result.probeId }));
	try {
		do {
			signal.throwIfAborted();
			await waitForSharedRead(new Promise<void>((resolve) => setTimeout(resolve, 100)), signal);
			({ result } = await http.json('/sessions/poll', DesktopSessionResponseSchema, {
				...options,
				body,
				signal,
			}));
		} while (result.kind === 'pending');
		signal.throwIfAborted();
		return result;
	} finally {
		if (result.kind === 'pending') {
			// Cancellation is independent of the closed view. The server also
			// expires abandoned probes if this request cannot be delivered.
			void http
				.request('/sessions/cancel', { ...options, body, signal: AbortSignal.timeout(3000) })
				.catch(() => undefined);
		}
	}
}
