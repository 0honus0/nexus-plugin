import type { HostConfirmation, SessionReconnect } from '../shared/workspace-types';

export type WorkspaceHostTrust = Omit<SessionReconnect, 'manual'>;

export function acceptWorkspaceHost(trust: WorkspaceHostTrust, host: HostConfirmation): WorkspaceHostTrust {
	if (!host.jump) return { ...trust, hostKeyFingerprint: host.fingerprint };
	return {
		...trust,
		jumpHostFingerprints: { ...trust.jumpHostFingerprints, [host.jump.connectionId]: host.fingerprint },
	};
}
