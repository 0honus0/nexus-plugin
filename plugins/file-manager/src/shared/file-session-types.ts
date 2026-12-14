import { z } from 'zod';

import { HostConfirmationSchema } from '../../../../shared/browser/connections/ssh-host-trust.js';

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

export const FileAttachmentSchema = z.strictObject({
	type: z.literal('attached'),
	attachmentId: z.uuid(),
});

export const FileSessionListSchema = z.strictObject({ items: z.array(FileSessionSchema) });

const FileOriginSchema = z.strictObject({
	host: z.string().min(1),
	port: z.number().int().min(1).max(65535),
	fingerprint: HostConfirmationSchema.shape.fingerprint,
	binding: z.hash('sha256'),
});

export const OpenFileSessionResultSchema = z.strictObject({
	result: z.discriminatedUnion('state', [
		z.strictObject({ state: z.literal('opened'), session: FileSessionSchema, origin: FileOriginSchema }),
		HostConfirmationSchema.extend({ state: z.literal('confirm-host') }),
	]),
});

export type FileSessionInfo = z.output<typeof FileSessionSchema>;
