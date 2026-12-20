import { ErrorCodeSchema } from '../shared/diagnostic-types.js';

export function terminalErrorCode(cause: unknown): string {
	for (let depth = 0; depth < 5 && cause && typeof cause === 'object'; depth++) {
		if ('code' in cause) {
			const parsed = ErrorCodeSchema.safeParse(cause.code);
			if (parsed.success && typeof parsed.data === 'string') return parsed.data;
		}
		cause = 'cause' in cause ? cause.cause : undefined;
	}
	return 'WORKSPACE_OPERATION_FAILED';
}

export class WorkspaceModuleError extends Error {
	constructor(readonly code: string) {
		super(code);
	}
}
