import type { CredentialInput } from '@nexus-terminal/credentials/credentials-client-api';
import { z } from 'zod';
import {
	type ConnectionInput,
	ConnectionCatalogSchema,
	ConnectionInputSchema,
	ConnectionsRevisionSchema,
} from './connection-types.js';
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

export interface ConnectionSaveInput {
	connection: ConnectionInput;
	requestId?: string;
	inlineCredential?: CredentialInput;
	expectedUpdatedAt?: number;
}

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
