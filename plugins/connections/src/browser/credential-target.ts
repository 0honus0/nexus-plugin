import type { Credential } from '@nexus-terminal/credentials/credentials-client-api';
import { canUseAsSshJumpHost, type Connection, type ConnectionType } from '../shared/connection-types.js';
import { acceptsCredential } from './credential-selection.js';

/** Only a confirmed credential snapshot can invalidate an existing reference. */
export function credentialTarget(
	connection: Connection,
	profiles: ReadonlyMap<string, Connection>,
	methods: ReadonlyMap<string, Credential['type']> | undefined,
): string | null {
	function invalid(id: string, protocol: ConnectionType | 'proxy') {
		if (!methods) return false;
		const method = methods.get(id);
		return !method || !acceptsCredential(protocol, method);
	}

	const { id, type, route, credentialId } = connection;
	if (credentialId ? invalid(credentialId, type) : type !== 'vnc') return id;
	if (type !== 'ssh') return null;
	if (route?.kind === 'proxy' && route.credentialId && invalid(route.credentialId, 'proxy')) return id;
	if (route?.kind !== 'jump') return null;
	for (const jumpId of route.connectionIds) {
		const jump = profiles.get(jumpId);
		if (!jump || !canUseAsSshJumpHost(jump)) return id;
		if (!jump.credentialId || invalid(jump.credentialId, 'ssh')) return jumpId;
	}
	return null;
}
