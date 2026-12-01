import type { ConnectionDialStage, ConnectionTestIssue } from '../shared/ssh-route-types.js';

export type ConnectionErrorCode =
	| 'CONNECTIONS_NOT_FOUND'
	| 'CONNECTIONS_TAG_NOT_FOUND'
	| 'CONNECTIONS_INVALID_REQUEST'
	| 'CONNECTIONS_JUMP_IN_USE'
	| 'CONNECTIONS_JUMP_INVALID'
	| 'CONNECTIONS_PROXY_CREDENTIAL_INVALID';

export class ConnectionError extends Error {
	override readonly name = 'ConnectionError';

	constructor(readonly code: ConnectionErrorCode) {
		super(code);
	}
}

export class ConnectionDialError extends Error implements ConnectionTestIssue {
	override readonly name = 'ConnectionDialError';
	readonly stage: ConnectionDialStage;
	readonly code: string;
	readonly connectionId?: string;
	readonly host?: string;
	readonly port?: number;
	readonly fingerprint?: string;
	readonly previousFingerprint?: string;

	constructor(
		public readonly issue: ConnectionTestIssue,
		options?: ErrorOptions,
	) {
		super(issue.code, options);
		this.stage = issue.stage;
		this.code = issue.code;
		this.connectionId = issue.connectionId;
		this.host = issue.host;
		this.port = issue.port;
		this.fingerprint = issue.fingerprint;
		this.previousFingerprint = issue.previousFingerprint;
	}
}
