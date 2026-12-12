import { z } from 'zod';
import { ConnectionCatalogSchema, ConnectionInputSchema, ConnectionsRevisionSchema } from './connection-types.js';
import {
	ConnectionTestResultSchema,
	SshFingerprintSchema,
	SshJumpFingerprintsSchema,
	TestCredentialSchema,
	sshJumpLimit,
} from './ssh-route-types.js';

export const ConnectionCatalogResponseSchema = ConnectionCatalogSchema.extend({
	revision: ConnectionsRevisionSchema.shape.revision,
});

export const ConnectionIdSchema = z.strictObject({ id: z.uuid() });

export const ConnectionWriteSchema = z.strictObject({
	connection: ConnectionInputSchema,
	requestId: z.uuid().optional(),
});

export const ConnectionUpdateSchema = ConnectionIdSchema.extend({ connection: ConnectionInputSchema });

export const ConnectionTestInputSchema = z.strictObject({
	connection: ConnectionInputSchema,
	connectionId: z.uuid().optional(),
	credential: TestCredentialSchema.optional(),
	targetFingerprint: SshFingerprintSchema.optional(),
	jumpHostFingerprints: SshJumpFingerprintsSchema.optional(),
	rememberJumpHosts: z.array(z.uuid()).max(sshJumpLimit).optional(),
});

export type ConnectionTestInput = z.infer<typeof ConnectionTestInputSchema>;

export const ConnectionTestResponseSchema = z.strictObject({ result: ConnectionTestResultSchema });
