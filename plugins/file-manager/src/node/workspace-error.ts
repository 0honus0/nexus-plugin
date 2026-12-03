import { FileHostConfirmationSchema } from '../shared/file-session-types.js';
import type { WorkspaceErrorCode } from '../shared/workspace-error-types.js';
import { describeWorkspaceError } from '../shared/workspace-diagnostic.js';

export { describeWorkspaceError };

export class WorkspaceError extends Error {
	constructor(
		readonly code: WorkspaceErrorCode,
		readonly status = 400,
	) {
		super(code);
	}
}

export function fileHostConfirmation(cause: unknown) {
	if (!cause || typeof cause !== 'object' || !('code' in cause)) return;
	const jump =
		cause.code === 'CONNECTIONS_JUMP_HOST_KEY_CHANGED' || cause.code === 'CONNECTIONS_JUMP_HOST_KEY_CONFIRM';
	if (
		!jump &&
		cause.code !== 'CONNECTIONS_TARGET_HOST_KEY_CHANGED' &&
		cause.code !== 'CONNECTIONS_TARGET_HOST_KEY_CONFIRM'
	)
		return;
	const error = cause as Record<string, unknown>;
	return FileHostConfirmationSchema.safeParse({
		fingerprint: error.fingerprint,
		previousFingerprint: error.previousFingerprint,
		jump: jump ? { connectionId: error.connectionId, host: error.host, port: error.port } : undefined,
	}).data;
}

export function describeWorkspaceRequestError(cause: unknown, operation: string) {
	return describeWorkspaceError(cause, operation, 'WORKSPACE_OPERATION_FAILED');
}
