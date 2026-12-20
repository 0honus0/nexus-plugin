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
