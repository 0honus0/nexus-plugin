import { ErrorDetailSchema, type ErrorDetail } from './workspace-diagnostic-types.js';

export function describeWorkspaceError(
	cause: unknown,
	operation: string,
	fallback: string,
	source: 'workspace' | 'file-manager' = 'workspace',
): ErrorDetail {
	// A wrapper may supply its own public code or retain the original as Error.cause.
	// Bound traversal even for a malformed cyclic error, and never copy arbitrary fields.
	for (let depth = 0; depth < 5 && cause && typeof cause === 'object'; depth++) {
		if ('code' in cause) {
			const detail = ErrorDetailSchema.safeParse({
				source: 'source' in cause ? cause.source : source,
				operation,
				code: cause.code,
				level: 'level' in cause ? cause.level : undefined,
			});
			if (detail.success) return detail.data;
		}
		cause = 'cause' in cause ? cause.cause : undefined;
	}
	return { source, operation, code: fallback };
}

export class WorkspaceModuleError extends Error {
	constructor(readonly code: string) {
		super(code);
	}
}
