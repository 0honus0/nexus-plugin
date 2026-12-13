import { z } from 'zod';

const fingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/u);

export interface HostTrust {
	readonly hostKeyFingerprint?: string;
	readonly jumpHostFingerprints?: Readonly<Record<string, string>>;
}

export const HostConfirmationSchema = z.strictObject({
	fingerprint,
	previousFingerprint: fingerprint.optional(),
	jump: z.strictObject({ connectionId: z.uuid(), host: z.string(), port: z.number().int() }).optional(),
});

export type HostConfirmation = z.infer<typeof HostConfirmationSchema>;

export function acceptHost(trust: HostTrust, host: HostConfirmation): HostTrust {
	if (!host.jump) return { ...trust, hostKeyFingerprint: host.fingerprint };
	return {
		...trust,
		jumpHostFingerprints: { ...trust.jumpHostFingerprints, [host.jump.connectionId]: host.fingerprint },
	};
}
