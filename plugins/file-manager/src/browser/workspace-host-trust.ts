import type { FileHostConfirmation, FileHostTrust } from '../shared/file-session-types';

export type WorkspaceHostTrust = FileHostTrust;

export function acceptWorkspaceHost(trust: WorkspaceHostTrust, host: FileHostConfirmation): WorkspaceHostTrust {
	if (!host.jump) return { ...trust, hostKeyFingerprint: host.fingerprint };
	return {
		...trust,
		jumpHostFingerprints: { ...trust.jumpHostFingerprints, [host.jump.connectionId]: host.fingerprint },
	};
}
