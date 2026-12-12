import { z } from 'zod';

const fingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/u);

export const FileHostTrustSchema = z.strictObject({
	hostKeyFingerprint: fingerprint.optional(),
	jumpHostFingerprints: z.record(z.uuid(), fingerprint).optional(),
});

export const OpenFileSessionSchema = FileHostTrustSchema.extend({ connectionId: z.uuid() });

export const FileHostConfirmationSchema = z.strictObject({
	fingerprint,
	previousFingerprint: fingerprint.optional(),
	jump: z.strictObject({ connectionId: z.uuid(), host: z.string(), port: z.number().int() }).optional(),
});

export const FileSessionIdentitySchema = z.object({
	connectionId: z.uuid(),
	serverIdentity: z.hash('sha256'),
});

export type FileSessionIdentity = z.output<typeof FileSessionIdentitySchema>;

export const FileSessionSchema = FileSessionIdentitySchema.strict().extend({
	id: z.uuid(),
	name: z.string(),
});

export function sameFileSessionIdentity(left: FileSessionIdentity, right: FileSessionIdentity): boolean {
	return left.connectionId === right.connectionId && left.serverIdentity === right.serverIdentity;
}

export const FileSessionListSchema = z.strictObject({ items: z.array(FileSessionSchema) });

export const OpenFileSessionResultSchema = z.strictObject({
	result: z.discriminatedUnion('state', [
		z.strictObject({ state: z.literal('opened'), session: FileSessionSchema }),
		FileHostConfirmationSchema.extend({ state: z.literal('confirm-host') }),
	]),
});

export type OpenFileSession = z.output<typeof OpenFileSessionSchema>;

export type FileHostTrust = z.output<typeof FileHostTrustSchema>;

export type FileHostConfirmation = z.output<typeof FileHostConfirmationSchema>;

export type FileSessionInfo = z.output<typeof FileSessionSchema>;
