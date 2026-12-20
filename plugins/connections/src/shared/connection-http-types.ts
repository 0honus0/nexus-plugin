import type { CredentialInput } from '@nexus-terminal/credentials/credentials-client-api';
import { type ConnectionInput, ConnectionCatalogSchema, ConnectionsRevisionSchema } from './connection-types.js';

export const ConnectionCatalogResponseSchema = ConnectionCatalogSchema.extend({
	revision: ConnectionsRevisionSchema.shape.revision,
});

export interface ConnectionSaveInput {
	connection: ConnectionInput;
	requestId?: string;
	inlineCredential?: CredentialInput;
	expectedUpdatedAt?: number;
}
