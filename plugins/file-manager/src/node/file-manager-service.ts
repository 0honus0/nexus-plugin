import { addAbortListener } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import type { Connection, ConnectionsApi, TrustedSshDialResult } from '@nexus-terminal/connections/connections-api';
import type { CredentialsApi } from '@nexus-terminal/credentials/credentials-api';
import type { RemoteToolsApi, RemoteToolsSessionApi } from '@nexus-terminal/remote-tools/remote-tools-api';
import type { PluginLogApi } from 'nexus-terminal/node';
import type { WebSocket } from 'ws';
import type { FileHostTrust, FileSessionInfo, OpenFileSession } from '../shared/file-session-types.js';
import { WorkspaceError, describeWorkspaceError } from './workspace-error.js';
import { WorkspaceFiles } from './workspace-files.js';
import { SshSessionScope } from '../../../../shared/node/lifecycle/ssh-session-scope.mjs';
import { WorkspaceTransfers, type TransferProgress } from './workspace-transfers.js';
import type { FileTransfer, SendFiles } from '../shared/workspace-file-operation-types.js';
import type { SendMethod } from '../shared/workspace-transfer-types.js';

const attachmentGrace = 10_000;

type FileEndpoint = Pick<Connection, 'host' | 'port' | 'credentialId'> &
	Pick<TrustedSshDialResult, 'username' | 'fingerprint' | 'hostKey'> & { readonly routeIdentity?: string };

interface FileSession {
	readonly info: FileSessionInfo;
	readonly endpoint: FileEndpoint;
	readonly serverIdentity: string;
	readonly connection: TrustedSshDialResult['connection'];
	readonly scope: SshSessionScope;
	readonly files: WorkspaceFiles;
	readonly remote: RemoteToolsSessionApi;
	stopObserving?: () => void;
	socket?: WebSocket;
	timer?: ReturnType<typeof setTimeout>;
}

function endpointFor(config: Connection, { username, hostKey, fingerprint }: TrustedSshDialResult): FileEndpoint {
	return {
		host: config.host,
		port: config.port,
		credentialId: config.credentialId,
		username,
		hostKey,
		fingerprint,
		routeIdentity: config.route && config.route.kind !== 'direct' ? JSON.stringify(config.route) : undefined,
	};
}

function serverIdentity(endpoint: FileEndpoint): string {
	return JSON.stringify([
		endpoint.host.toLowerCase(),
		endpoint.port,
		endpoint.fingerprint,
		endpoint.username,
		endpoint.routeIdentity,
	]);
}

/** A file session owns its SSH connection, open operations and transfers. */
export class FileManagerService {
	readonly #lifetime = new AbortController();
	readonly #sessions = new Map<string, FileSession>();
	readonly #closing = new Map<string, Promise<void>>();
	readonly #opening = new Set<Promise<FileSessionInfo>>();
	readonly transfers: WorkspaceTransfers;

	constructor(
		private readonly connections: ConnectionsApi,
		private readonly credentials: CredentialsApi,
		private readonly tools: RemoteToolsApi,
		private readonly signal: AbortSignal,
		private readonly log: PluginLogApi,
	) {
		this.transfers = new WorkspaceTransfers(signal, (task) =>
			log.report({
				level: task.state === 'failed' || task.state === 'unknown' ? 'error' : 'info',
				code: 'WORKSPACE_TRANSFER_STATE_CHANGED',
				params: { taskId: task.id, kind: task.kind, state: task.state, method: task.method ?? '' },
			}),
		);
	}

	open(input: OpenFileSession, request: AbortSignal): Promise<FileSessionInfo> {
		const active = AbortSignal.any([request, this.signal, this.#lifetime.signal]);
		active.throwIfAborted();
		if (this.#sessions.size + this.#opening.size >= 32) throw new WorkspaceError('WORKSPACE_SESSION_LIMIT', 409);
		const opening = this.#open(input, active);
		this.#opening.add(opening);
		return opening.finally(() => this.#opening.delete(opening));
	}

	async #open(input: OpenFileSession, active: AbortSignal): Promise<FileSessionInfo> {
		const scope = new SshSessionScope();
		let opened: TrustedSshDialResult | undefined;
		let files: WorkspaceFiles | undefined;
		try {
			const config = await this.#configuration(input.connectionId);
			opened = await this.#dial(config, input, active);
			active.throwIfAborted();
			const info = { id: randomUUID(), connectionId: config.id, name: config.name };
			const endpoint = endpointFor(config, opened);
			const identity = serverIdentity(endpoint);
			const remote = this.tools.bind(opened.connection, scope);
			files = new WorkspaceFiles(opened.connection, undefined, identity);
			const session: FileSession = {
				info,
				endpoint,
				serverIdentity: identity,
				connection: opened.connection,
				files,
				scope,
				remote,
			};
			session.stopObserving = opened.connection.onStateChange(({ state }) => {
				if (state !== 'connected') this.#closeInBackground(info.id);
			});
			if (opened.connection.getState().state !== 'connected') {
				session.stopObserving();
				throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
			}
			this.#sessions.set(info.id, session);
			this.#expireUnattached(session);
			return info;
		} catch (cause) {
			await Promise.allSettled([scope.close(), files?.dispose()]);
			await opened?.connection.close().catch(() => {});
			throw cause;
		}
	}

	async #configuration(id: string): Promise<Connection> {
		const config = await this.connections.get(id);
		if (!config || config.type !== 'ssh') throw new WorkspaceError('WORKSPACE_CONNECTION_REQUIRED', 409);
		if (!config.credentialId) throw new WorkspaceError('WORKSPACE_CREDENTIAL_REQUIRED', 409);
		return config;
	}

	async #dial(config: Connection, trust: FileHostTrust, active: AbortSignal): Promise<TrustedSshDialResult> {
		active.throwIfAborted();
		const controller = new AbortController();
		// The request owns the handshake. After it succeeds, session disposal owns the connection.
		using cancel = addAbortListener(active, () => controller.abort(active.reason));
		return await this.connections.dialTrustedSsh(config, {
			hostKeyFingerprint: trust.hostKeyFingerprint,
			jumpHostFingerprints: trust.jumpHostFingerprints,
			keepaliveInterval: 15_000,
			keepaliveCountMax: 3,
			readyTimeout: 20_000,
			signal: controller.signal,
		});
	}

	#get(id: string): FileSession {
		this.signal.throwIfAborted();
		const session = this.#sessions.get(id);
		if (!session) throw new WorkspaceError('WORKSPACE_SESSION_NOT_FOUND', 404);
		return session;
	}

	attach(id: string, socket: WebSocket): void {
		const session = this.#get(id);
		if (session.socket) throw new WorkspaceError('WORKSPACE_ALREADY_ATTACHED', 409);
		clearTimeout(session.timer);
		session.socket = socket;
		let alive = true;
		socket.on('message', () => socket.close(1008));
		socket.on('pong', () => (alive = true));
		const heartbeat = setInterval(() => {
			if (!alive) socket.terminate();
			else if (socket.readyState === 1) {
				alive = false;
				socket.ping();
			}
		}, 15_000);
		heartbeat.unref();
		socket.once('close', (code) => {
			clearInterval(heartbeat);
			if (this.#sessions.get(id) !== session || session.socket !== socket) return;
			session.socket = undefined;
			if (code === 1000) this.#closeInBackground(id);
			else this.#expireUnattached(session);
		});
	}

	#expireUnattached(session: FileSession): void {
		clearTimeout(session.timer);
		session.timer = setTimeout(() => this.#closeInBackground(session.info.id), attachmentGrace);
		session.timer.unref();
	}

	close(id: string): Promise<void> {
		const pending = this.#closing.get(id);
		if (pending) return pending;
		const session = this.#sessions.get(id);
		if (!session) return Promise.resolve();
		this.#sessions.delete(id);
		clearTimeout(session.timer);
		session.stopObserving?.();
		session.socket?.close(1000);
		const closing = Promise.resolve().then(async () => {
			try {
				await this.transfers.cancelSession(id);
			} finally {
				try {
					const results = await Promise.allSettled([session.files.dispose(), session.scope.close()]);
					const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
					if (failures.length) throw new AggregateError(failures, 'WORKSPACE_SESSION_CLOSE_FAILED');
				} finally {
					await session.connection.close();
				}
			}
		});
		this.#closing.set(id, closing);

		const forget = () => this.#closing.delete(id);

		void closing.then(forget, forget);
		return closing;
	}

	#closeInBackground(id: string): void {
		void this.close(id).catch((cause) =>
			this.log.report({
				level: 'warn',
				code: 'WORKSPACE_SESSION_CLOSE_FAILED',
				params: {
					causeCode: String(describeWorkspaceError(cause, 'close', 'WORKSPACE_SESSION_CLOSE_FAILED').code),
				},
			}),
		);
	}

	async dispose(): Promise<void> {
		this.#lifetime.abort();
		const closing = Array.from(this.#sessions.keys(), (id) => this.close(id));
		await Promise.allSettled([...new Set([...this.#opening, ...closing, ...this.#closing.values()])]);
		await this.transfers.dispose();
	}

	async startFileTransfer(destinationId: string, input: FileTransfer, signal?: AbortSignal) {
		signal?.throwIfAborted();
		const from = this.#get(input.sourceSessionId);
		const to = this.#get(destinationId);
		// Fast root-level conflict check preserves the existing explicit overwrite confirmation.
		if (
			!input.overwrite &&
			(await to.files.hasDestinationConflict(input.destination, input.paths, { signal, mergeDirectories: true }))
		)
			throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
		signal?.throwIfAborted();
		if (this.#sessions.get(from.info.id) !== from || this.#sessions.get(to.info.id) !== to)
			throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
		return this.transfers.start(
			{
				kind: input.move ? 'move' : 'copy',
				label: input.paths[0].split('/').pop() ?? '',
				source: from.info.name,
				destination: to.info.name,
				paths: input.paths,
				destinationPath: input.destination,
				sessionIds: [...new Set([from.info.id, to.info.id])],
			},
			(progress, overwrite) => {
				const source = this.#get(input.sourceSessionId);
				const destination = this.#get(destinationId);
				return this.#copyFiles(
					source,
					destination,
					{ ...input, overwrite: input.overwrite || overwrite },
					progress,
				);
			},
			{ retryable: true },
		).task;
	}

	async startSavedFileTransfer(sourceSessionId: string, input: SendFiles, signal: AbortSignal) {
		signal.throwIfAborted();
		const { batchId, targets, paths, method } = input;
		const destinations = targets
			.toSorted((a, b) => a.connectionId.localeCompare(b.connectionId))
			.map(({ connectionId, destination }) => [connectionId, destination]);
		const identity = createHash('sha256')
			.update(JSON.stringify([sourceSessionId, destinations, paths, method]))
			.digest('hex');
		const previous = this.transfers.replayBatch(batchId, identity);
		if (previous) return previous;
		const session = this.#get(sourceSessionId);
		if (targets.some(({ connectionId }) => connectionId === session.info.connectionId))
			throw new WorkspaceError('WORKSPACE_TRANSFER_SAME_PATH', 409);
		const catalog = await this.connections.list();
		signal.throwIfAborted();
		this.#get(sourceSessionId);
		const names = new Map(catalog.connections.map(({ id, name }) => [id, name]));
		return this.transfers.startBatch(
			batchId,
			identity,
			targets.map(({ connectionId: targetId, destination }) => ({
				input: {
					kind: 'copy',
					label: paths[0].split('/').pop() ?? '',
					source: session.info.name,
					destination: names.get(targetId) ?? targetId,
					paths,
					destinationPath: destination,
					sessionIds: [sourceSessionId],
				},

				action: async (progress, overwrite, trust) => {
					const source = this.#get(sourceSessionId);
					progress.update({ state: 'connecting' });
					const config = await this.#configuration(targetId);
					progress.signal.throwIfAborted();
					const opened = await this.#dial(config, trust, progress.signal);
					const { connection } = opened;
					const endpoint = endpointFor(config, opened);
					const identity = serverIdentity(endpoint);
					const files = new WorkspaceFiles(connection);
					try {
						progress.signal.throwIfAborted();
						if (this.#sessions.get(sourceSessionId) !== source)
							throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
						await this.#copyFiles(
							source,
							{ files, endpoint, serverIdentity: identity },
							{ sourceSessionId, paths, destination, overwrite, move: false },
							progress,
							method,
						);
					} finally {
						try {
							await files.dispose();
						} finally {
							await connection.close().catch((cause) =>
								this.log.report({
									level: 'warn',
									code: 'WORKSPACE_SESSION_CLOSE_FAILED',
									params: {
										causeCode: String(
											describeWorkspaceError(cause, 'transfer', 'WORKSPACE_SESSION_CLOSE_FAILED')
												.code,
										),
									},
								}),
							);
						}
					}
				},
			})),
		);
	}

	async #copyFiles(
		source: FileSession,
		target: Pick<FileSession, 'files' | 'endpoint' | 'serverIdentity'>,
		input: FileTransfer,
		progress: TransferProgress,
		method: SendMethod = 'auto',
	) {
		const sameServer = source.serverIdentity === target.serverIdentity;
		const requireNative = method === 'rsync' || method === 'scp';
		const native = method !== 'sftp' && !target.endpoint.routeIdentity;
		if (requireNative && !native) throw new WorkspaceError('WORKSPACE_TRANSFER_METHOD_UNAVAILABLE', 409);
		await source.files.transferTo(
			target.files,
			input,
			progress.signal,
			sameServer,
			progress,
			!native
				? undefined
				: async (stage, paths, filesOnly, onProgress) => {
						// Resolve credentials only for this execution, never retain them in task history.
						const endpoint = sameServer && !requireNative ? undefined : target.endpoint;
						const authentication = endpoint?.credentialId
							? await this.credentials.resolve(endpoint.credentialId)
							: undefined;
						progress.signal.throwIfAborted();
						if (endpoint && (!authentication || authentication.username !== endpoint.username))
							throw new WorkspaceError('WORKSPACE_CREDENTIAL_REQUIRED', 409);
						return source.remote.copyFiles(
							{
								paths,
								destination: stage,
								filesOnly,
								method,
								...(endpoint && authentication
									? {
											target: {
												...endpoint,
												hostKey: Uint8Array.from(endpoint.hostKey),
												authentication:
													authentication.type === 'password'
														? {
																type: 'password' as const,
																password: authentication.password,
															}
														: {
																type: 'key' as const,
																privateKey: authentication.privateKey,
																passphrase: authentication.passphrase,
															},
											},
										}
									: {}),
							},
							{
								signal: progress.signal,
								onProgress,

								onMethod: (method) => progress.update({ state: 'transferring', method }),
							},
						);
					},
			requireNative || undefined,
		);
	}

	sessionFiles(id: string) {
		const { files, remote, info } = this.#get(id);
		return { files, remote, name: info.name };
	}

	files(id: string) {
		return this.#get(id).files;
	}

	list(): FileSessionInfo[] {
		this.signal.throwIfAborted();
		return Array.from(this.#sessions.values(), ({ info }) => info);
	}
}
