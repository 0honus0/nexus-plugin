import { WorkspaceTransfers, type TransferProgress } from './workspace-transfers';
import type { FileTransfer, SendFiles } from '../shared/workspace-file-operation-types';
import type { SendMethod } from '../shared/workspace-transfer-types';
import { randomUUID, createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { addAbortListener, EventEmitter } from 'node:events';
import { Terminal } from '@xterm/headless';
import { SerializeAddon } from '@xterm/addon-serialize';
import type { Terminal as BrowserTerminal } from '@xterm/xterm';
import type { WebSocket } from 'ws';
import type { ClientChannel } from 'ssh2';
import type { SshConnectionApi } from '@nexus-terminal/ssh/ssh-api';
import type { Connection, ConnectionsApi } from '@nexus-terminal/connections/connections-api';
import type { CredentialsApi } from '@nexus-terminal/credentials/credentials-api';
import type { PluginDatabaseApi } from 'nexus-terminal/node';
import {
	TerminalInputSchema,
	type SessionCreate,
	type SessionInfo,
	type SessionReconnect,
} from '../shared/workspace-types';
import type { WorkspaceSessionPresentation } from '../shared/workspace-layout-types';
import { WorkspaceStorage } from './workspace-storage.js';
import { WorkspaceSessionScope } from './workspace-session-scope.js';
import { WorkspaceError, describeWorkspaceError } from './workspace-error';
import type { RemoteToolsApi, RemoteToolsSessionApi } from '@nexus-terminal/remote-tools/remote-tools-api';
import { WorkspaceStatus } from './workspace-status';
import type { PluginLogApi } from 'nexus-terminal/node';
import { WorkspaceFiles } from './workspace-files';
import { WorkspaceDirectory } from './workspace-directory';
import { TerminalBackpressure } from './terminal-backpressure';
import { WorkspaceSuspendedOutput } from './workspace-suspended-output';

export { WorkspaceError } from './workspace-error';

interface LiveTerminal {
	channel: ClientChannel;
	output: TerminalBackpressure;
	status: WorkspaceStatus;
	directory: WorkspaceDirectory;
}

interface LiveSession {
	scope: WorkspaceSessionScope;
	serverIdentity: string;
	endpoint: {
		host: string;
		port: number;
		username: string;
		credentialId: string;
		credentialUpdatedAt: number;
		hostKey: Buffer;
		fingerprint: string;
		routeIdentity?: string;
	};
	connection: SshConnectionApi;
	remote: RemoteToolsSessionApi;
	terminal?: LiveTerminal;
	files: WorkspaceFiles;
	unsubscribe?: () => void;
}

interface Session {
	info: SessionInfo;
	terminal?: WorkspaceTerminal;
	endpoint?: LiveSession['endpoint'];
	live?: LiveSession;
	socket?: WebSocket;
	attaching?: WebSocket;
	timer?: ReturnType<typeof setTimeout>;
	queue: Promise<void>;
	generation: number;
	closed: boolean;
	suspending: boolean;
	cleanup?: Promise<void>;
	recovery?: { controller: AbortController; task: Promise<void> };
	outputLog?: WorkspaceSuspendedOutput;
}

class WorkspaceTerminal extends Terminal {
	readonly serializer = new SerializeAddon();

	constructor(cols = 80, rows = 24) {
		super({ cols, rows, scrollback: 2000, allowProposedApi: true });
		this.serializer.activate(this as unknown as BrowserTerminal);
	}
}

function routeIdentity(config: Connection) {
	return config.route && config.route.kind !== 'direct' ? JSON.stringify(config.route) : undefined;
}

function fileServerIdentity(endpoint: LiveSession['endpoint']) {
	return JSON.stringify([
		endpoint.host.toLowerCase(),
		endpoint.port,
		endpoint.fingerprint,
		endpoint.username,
		endpoint.routeIdentity,
	]);
}

function monitorSocket(socket: WebSocket) {
	let alive = true;
	socket.on('pong', () => {
		alive = true;
	});
	const heartbeat = setInterval(() => {
		if (!alive) {
			socket.terminate();
			return;
		}
		alive = false;
		if (socket.readyState === 1) socket.ping();
	}, 15000);
	heartbeat.unref();
	socket.once('close', () => clearInterval(heartbeat));
}

/** Marked sessions survive frontend detach; unmarked sessions retain the existing reconnect grace. */
export class WorkspaceService {
	readonly #storage: WorkspaceStorage;
	readonly #sessions = new Map<string, Session>();
	readonly #events = new EventEmitter();
	readonly #closing = new Map<string, Promise<void>>();
	readonly transfers: WorkspaceTransfers;
	#creating = 0;

	constructor(
		database: PluginDatabaseApi,
		private readonly connections: ConnectionsApi,
		private readonly credentials: CredentialsApi,
		private readonly signal: AbortSignal,
		private readonly log: PluginLogApi,
		private readonly remoteTools: RemoteToolsApi,
	) {
		this.#storage = new WorkspaceStorage(database);
		this.#events.setMaxListeners(0);
		this.transfers = new WorkspaceTransfers(signal, (task) =>
			log.report({
				level: task.state === 'failed' || task.state === 'unknown' ? 'error' : 'info',
				code: 'WORKSPACE_TRANSFER_STATE_CHANGED',
				params: { taskId: task.id, kind: task.kind, state: task.state, method: task.method ?? '' },
			}),
		);
	}

	#changed(): void {
		for (const fn of this.#events.listeners('change')) {
			try {
				fn();
			} catch {}
		}
	}

	#get(id: string): Session {
		this.signal.throwIfAborted();
		const s = this.#sessions.get(id);
		if (!s || s.closed) throw new WorkspaceError('WORKSPACE_SESSION_NOT_FOUND', 404);
		return s;
	}

	list() {
		this.signal.throwIfAborted();
		return [...this.#sessions.values()].map((s) => ({ ...s.info }));
	}

	close(id: string): Promise<void> {
		const existing = this.#closing.get(id);
		if (existing) return existing;
		const s = this.#sessions.get(id);
		if (!s || s.closed) return Promise.resolve();
		s.closed = true;
		this.#sessions.delete(id);
		s.outputLog = undefined;
		clearTimeout(s.timer);
		s.recovery?.controller.abort();
		const live = s.live;
		s.live = undefined;
		const cleanup = Promise.resolve().then(async () => {
			s.socket?.close(1000);
			s.attaching?.close(1000);
			await s.recovery?.task.catch(() => {});
			try {
				await (live ? this.#closeLive(s, live) : s.cleanup);
			} finally {
				await s.queue.catch(() => {});
				s.terminal?.dispose();
			}
		});
		this.#closing.set(id, cleanup);
		void cleanup
			.then(
				() => this.#closing.delete(id),
				(cause) => {
					this.#closing.delete(id);
					this.log.report({
						level: 'error',
						code: 'WORKSPACE_SESSION_CLOSE_FAILED',
						params: {
							causeCode: String(
								describeWorkspaceError(cause, 'close', 'WORKSPACE_SESSION_CLOSE_FAILED').code,
							),
						},
					});
				},
			)
			.catch(() => {
				/* A log sink must not turn background cleanup into an unhandled rejection. */
			});
		// State means no longer callable; disposal can continue after this notification.
		this.#changed();
		return cleanup;
	}

	#closeInBackground(id: string) {
		// close already reports cleanup failures; event callbacks have no caller
		// to receive its rejection, unlike an awaited HTTP close operation.
		void this.close(id).catch(() => {});
	}

	#releaseInBackground(id: string) {
		void this.release(id).catch((cause) =>
			this.log.report({
				level: 'error',
				code: 'WORKSPACE_OPERATION_FAILED',
				params: {
					causeCode: String(describeWorkspaceError(cause, 'close', 'WORKSPACE_OPERATION_FAILED').code),
				},
			}),
		);
	}

	markForSuspend(id: string, marked: boolean, expected?: { attachmentId?: string }): SessionInfo {
		const s = this.#get(id);
		const terminal = this.#getTerminal(s);
		this.#checkAttachment(s, expected);
		if (s.suspending || s.info.state !== 'attached' || s.info.terminal !== 'running')
			throw new WorkspaceError('WORKSPACE_SESSION_BUSY', 409);
		this.#setSuspendMark(s, terminal, marked);
		this.#changed();
		return { ...s.info };
	}

	#setSuspendMark(s: Session, terminal: WorkspaceTerminal, marked: boolean) {
		s.info.markedForSuspend = marked;
		if (marked && !s.outputLog) {
			const outputLog = new WorkspaceSuspendedOutput();
			const buffer = terminal.buffer.normal;
			const rows: string[] = [];
			for (let i = 0; i <= buffer.baseY + buffer.cursorY; i++) {
				const line = buffer.getLine(i);
				if (i && !line?.isWrapped) rows.push('\r\n');
				rows.push(line?.translateToString(!buffer.getLine(i + 1)?.isWrapped) ?? '');
			}
			outputLog.append(rows.join(''));
			s.outputLog = outputLog;
			s.info.outputLogId = outputLog.id;
		} else if (!marked) {
			s.outputLog = undefined;
			delete s.info.outputLogId;
		}
	}

	renameSuspended(id: string, name: string, logId: string): SessionInfo {
		const s = this.#get(id);
		this.#outputLog(s, logId);
		if (!s.info.markedForSuspend || s.suspending) throw new WorkspaceError('WORKSPACE_SESSION_BUSY', 409);
		s.info.name = name;
		this.#changed();
		return { ...s.info };
	}

	historyPage(id: string, logId: string, before?: number) {
		return this.#outputLog(this.#get(id), logId).page(before);
	}

	exportSessionLog(id: string, logId: string) {
		const s = this.#get(id);
		const name = [...s.info.name.replace(/[^\p{L}\p{N}_-]+/gu, '-')].slice(0, 60).join('');
		return { name: `ssh-${name || 'session'}-${s.info.id}.log`, data: this.#outputLog(s, logId).export() };
	}

	#outputLog(s: Session, logId: string): WorkspaceSuspendedOutput {
		if (!s.outputLog || s.outputLog.id !== logId) throw new WorkspaceError('WORKSPACE_SESSION_NOT_FOUND', 404);
		return s.outputLog;
	}

	#checkAttachment(s: Session, expected?: { attachmentId?: string }) {
		if (expected && expected.attachmentId !== s.info.attachmentId)
			throw new WorkspaceError('WORKSPACE_SESSION_BUSY', 409);
	}

	closeSuspended(id: string, logId?: string): Promise<void> {
		const s = this.#sessions.get(id);
		if (!s || s.closed) return Promise.resolve();
		if (logId) this.#outputLog(s, logId);
		if (s.info.state !== 'suspended' || s.attaching || s.suspending)
			throw new WorkspaceError('WORKSPACE_SESSION_BUSY', 409);
		return this.close(id);
	}

	async release(
		id: string,
		presentation?: WorkspaceSessionPresentation,
		expected?: { attachmentId?: string },
	): Promise<void> {
		const s = this.#sessions.get(id);
		if (!s || s.closed) return;
		if (s.suspending) throw new WorkspaceError('WORKSPACE_SESSION_BUSY', 409);
		if (s.info.state === 'suspended') return;
		this.#checkAttachment(s, expected);
		if (s.info.markedForSuspend && s.live) await this.suspend(id, presentation);
		// close() retires the ID immediately; dispose() drains transport cleanup even after the HTTP reply.
		else this.#closeInBackground(id);
	}

	#grace(s: Session) {
		clearTimeout(s.timer);
		s.timer = setTimeout(() => {
			this.#releaseInBackground(s.info.id);
		}, 10000);
		s.timer.unref();
	}

	#getLive(s: Session): LiveSession {
		if (!s.live) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
		return s.live;
	}

	#getTerminal(s: Session): WorkspaceTerminal {
		if (!s.terminal) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST', 409);
		return s.terminal;
	}

	async #closeLive(s: Session, live: LiveSession) {
		const failures: unknown[] = [];
		// Let transfer rollback use the old SSH connection before closing it.
		for (const release of [
			() => live.unsubscribe?.(),
			() => live.terminal?.output.dispose(),
			() => live.terminal?.status.dispose(),
			() => live.terminal?.directory.close(),
			() => this.transfers.cancelSession(s.info.id),
			() => live.scope.close(),
			() => live.files.dispose(),
			() => live.terminal?.channel.destroy(),
			() => live.connection.close(),
		]) {
			try {
				await release();
			} catch (cause) {
				failures.push(cause);
			}
		}
		if (failures.length) throw new AggregateError(failures, 'WORKSPACE_SESSION_CLOSE_FAILED');
	}

	async #configuration(id: string) {
		const config = await this.connections.get(id);
		if (!config || config.type !== 'ssh') throw new WorkspaceError('WORKSPACE_CONNECTION_REQUIRED', 409);
		if (!config.credentialId) throw new WorkspaceError('WORKSPACE_CREDENTIAL_REQUIRED', 409);
		const credential = await this.credentials.get(config.credentialId);
		if (!credential) throw new WorkspaceError('WORKSPACE_CREDENTIAL_REQUIRED', 409);
		return { ...config, credentialId: config.credentialId, credentialUpdatedAt: credential.updatedAt };
	}

	async #dial(
		config: Connection & { credentialId: string; credentialUpdatedAt: number },
		input: Pick<SessionCreate, 'hostKeyFingerprint' | 'jumpHostFingerprints'>,
		signal: AbortSignal,
		previousFingerprint?: string,
	) {
		const known = await this.#storage.getHostKey(config.host, config.port);
		signal.throwIfAborted();
		const trusted = previousFingerprint ?? known?.fingerprint;
		let observed: string | undefined;
		let hostKey: Buffer | undefined;
		const options = {
			keepaliveInterval: 15000,
			keepaliveCountMax: 3,
			readyTimeout: 20000,
			signal,

			hostVerifier(key: Buffer) {
				hostKey = Buffer.from(key);
				observed = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
				return observed === (input.hostKeyFingerprint ?? trusted);
			},
		};
		try {
			const matched = await this.connections.dialSsh(config, {
				...options,
				jumpHostFingerprints: input.jumpHostFingerprints,
			});
			if (!observed || observed !== (input.hostKeyFingerprint ?? trusted) || !hostKey || signal.aborted) {
				await matched.connection.close().catch(() => {});
				signal.throwIfAborted();
				throw new WorkspaceError('WORKSPACE_CONNECTION_REQUIRED', 409);
			}
			return {
				connection: matched.connection,
				endpoint: {
					host: config.host,
					port: config.port,
					username: matched.username,
					credentialId: config.credentialId,
					credentialUpdatedAt: config.credentialUpdatedAt,
					hostKey,
					fingerprint: observed,
					routeIdentity: routeIdentity(config),
				},
			};
		} catch (cause) {
			signal.throwIfAborted();
			if (
				cause &&
				typeof cause === 'object' &&
				'code' in cause &&
				(cause.code === 'CONNECTIONS_JUMP_HOST_KEY_CONFIRM' ||
					cause.code === 'CONNECTIONS_JUMP_HOST_KEY_CHANGED') &&
				'connectionId' in cause &&
				typeof cause.connectionId === 'string' &&
				'fingerprint' in cause &&
				typeof cause.fingerprint === 'string' &&
				'host' in cause &&
				typeof cause.host === 'string' &&
				'port' in cause &&
				typeof cause.port === 'number'
			)
				throw new WorkspaceError(
					cause.code === 'CONNECTIONS_JUMP_HOST_KEY_CHANGED'
						? 'WORKSPACE_HOST_KEY_CHANGED'
						: 'WORKSPACE_HOST_KEY_CONFIRM',
					409,
					cause.fingerprint,
					'previousFingerprint' in cause && typeof cause.previousFingerprint === 'string'
						? cause.previousFingerprint
						: undefined,
					{ connectionId: cause.connectionId, host: cause.host, port: cause.port },
				);
			if (observed && observed !== (input.hostKeyFingerprint ?? trusted))
				throw new WorkspaceError(
					trusted ? 'WORKSPACE_HOST_KEY_CHANGED' : 'WORKSPACE_HOST_KEY_CONFIRM',
					409,
					observed,
					trusted,
				);
			throw cause;
		}
	}

	async #openLive(
		s: Session,
		config: Connection & { credentialId: string; credentialUpdatedAt: number },
		input: Pick<SessionCreate, 'hostKeyFingerprint' | 'jumpHostFingerprints'>,
		lifetime: AbortSignal,
		manual: boolean,
	) {
		const controller = new AbortController();
		using cancel = addAbortListener(lifetime, () => controller.abort(lifetime.reason));
		let connection: SshConnectionApi | undefined;
		let channel: ClientChannel | undefined;
		const scope = new WorkspaceSessionScope();
		try {
			lifetime.throwIfAborted();
			const match = await this.#dial(config, input, controller.signal, s.endpoint?.fingerprint);
			connection = match.connection;
			lifetime.throwIfAborted();
			const endpoint = match.endpoint;
			if (!manual && s.endpoint && endpoint.username !== s.endpoint.username)
				throw new WorkspaceError('WORKSPACE_RECONNECT_CREDENTIAL_CHANGED', 409);
			if (s.terminal) {
				channel = await connection.shell({
					pty: { term: 'xterm-256color', cols: s.terminal.cols, rows: s.terminal.rows },
				});
				lifetime.throwIfAborted();
			}
			if (input.hostKeyFingerprint) {
				await this.#storage.saveHostKey(config.host, config.port, input.hostKeyFingerprint, lifetime);
				lifetime.throwIfAborted();
			}
			if (connection.getState().state !== 'connected' || channel?.destroyed)
				throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
			const remote = this.remoteTools.bind(connection, scope);
			const serverIdentity = fileServerIdentity(endpoint);
			const live: LiveSession = {
				connection,
				scope,
				endpoint,
				serverIdentity,
				remote,
				terminal: channel && {
					channel,
					output: new TerminalBackpressure(channel, () => s.socket),
					directory: new WorkspaceDirectory(remote, channel),
					status: new WorkspaceStatus(remote, this.log),
				},
				files: new WorkspaceFiles(
					connection,
					(count) => {
						if (s.live !== live) return;
						s.info.transfers = count;
						this.#changed();
					},
					serverIdentity,
				),
			};
			return live;
		} catch (cause) {
			controller.abort();
			await Promise.allSettled([
				Promise.resolve().then(() => channel?.destroy()),
				Promise.resolve().then(() => connection?.close()),
				scope.close(),
			]);
			throw cause;
		}
	}

	#sendSnapshot(s: Session) {
		const { terminal, socket } = s;
		if (!terminal || socket?.readyState !== 1) return;
		socket.send(
			JSON.stringify({
				type: 'snapshot',
				data: terminal.serializer.serialize(s.outputLog ? { scrollback: 400 } : undefined),
				closed: s.info.terminal !== 'running',
				...(s.info.terminal === 'lost' ? { lost: true } : {}),
				generation: s.generation,
				cols: terminal.cols,
				rows: terminal.rows,
			}),
		);
	}

	#install(s: Session, live: LiveSession) {
		s.live = live;
		s.endpoint = live.endpoint;
		if (s.terminal && live.terminal) this.#installTerminal(s, live, s.terminal, live.terminal);
		live.unsubscribe = live.connection.onStateChange((state) => {
			if (state.state === 'closed' || state.state === 'failed') this.#lost(s, live);
		});
	}

	#installTerminal(
		s: Session,
		live: LiveSession,
		terminal: WorkspaceTerminal,
		{ channel, directory, output: backpressure }: LiveTerminal,
	) {
		s.info.terminal = 'running';
		const decoder = new StringDecoder('utf8');

		const output = (text: string) => {
			if (!text || s.closed || s.live !== live) return;
			backpressure.parsing(true);
			s.queue = s.queue
				.then(
					() =>
						new Promise<void>((resolve) => {
							if (s.closed) return resolve();
							terminal.write(text, () => {
								s.outputLog?.append(text);
								const socket = s.socket;
								if (socket?.readyState === 1) {
									// The decoder ensures every binary frame starts on a character boundary.
									socket.send(Buffer.from(text, 'utf8'), (cause) => {
										if (cause && socket.readyState === 1) socket.terminate();
									});
								}
								resolve();
								backpressure.parsing(false);
							});
						}),
				)
				.catch(() => this.#closeInBackground(s.info.id));
		};

		channel.on('data', (bytes: Buffer) => {
			if (s.live === live) output(decoder.write(directory.filterOutput(bytes)));
		});

		const terminalClosed = () => {
			if (s.closed || s.live !== live || s.info.terminal !== 'running') return;
			output(decoder.end());
			s.info.terminal = 'closed';
			s.queue = s.queue.then(() => {
				backpressure.dispose();
				if (s.live === live && s.socket?.readyState === 1) s.socket.send(JSON.stringify({ type: 'closed' }));
			});
			if (s.info.markedForSuspend) {
				this.#lost(s, live);
				return;
			}
			this.#changed();
		};

		channel.once('close', terminalClosed);
		channel.once('error', terminalClosed);
	}

	#lost(s: Session, live: LiveSession) {
		if (s.closed || s.live !== live) return;
		if (!s.terminal) return this.#closeInBackground(s.info.id);
		s.live = undefined;
		s.info.terminal = 'lost';
		s.info.transfers = 0;
		s.socket?.resume();
		if (s.info.markedForSuspend) {
			clearTimeout(s.timer);
			s.info.state = 'suspended';
			const socket = s.socket;
			s.socket = undefined;
			socket?.close(1001);
		}
		s.cleanup = this.#closeLive(s, live).catch((cause) => {
			this.log.report({
				level: 'error',
				code: 'WORKSPACE_SESSION_CLOSE_FAILED',
				params: {
					causeCode: String(describeWorkspaceError(cause, 'close', 'WORKSPACE_SESSION_CLOSE_FAILED').code),
				},
			});
		});
		if (s.socket?.readyState === 1) s.socket.send(JSON.stringify({ type: 'ssh-lost' }));
		this.#changed();
	}

	async create(input: SessionCreate, requestSignal?: AbortSignal) {
		const lifetime = requestSignal ? AbortSignal.any([this.signal, requestSignal]) : this.signal;
		lifetime.throwIfAborted();
		if (this.#sessions.size + this.#creating >= 16) throw new WorkspaceError('WORKSPACE_SESSION_LIMIT', 409);
		this.#creating++;
		let session: Session | undefined;
		let live: LiveSession | undefined;
		try {
			const config = await this.#configuration(input.connectionId);
			lifetime.throwIfAborted();
			const { mode } = input;
			const s: Session = {
				info: {
					id: randomUUID(),
					connectionId: config.id,
					mode,
					name: config.name,
					state: 'disconnected',
					markedForSuspend: false,
					terminal: mode === 'terminal' ? 'running' : 'closed',
					transfers: 0,
					createdAt: Date.now(),
				},
				terminal: mode === 'terminal' ? new WorkspaceTerminal() : undefined,
				queue: Promise.resolve(),
				generation: 0,
				closed: false,
				suspending: false,
			};
			session = s;
			live = await this.#openLive(s, config, input, lifetime, true);
			lifetime.throwIfAborted();
			if (live.connection.getState().state !== 'connected' || live.terminal?.channel.destroyed)
				throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
			this.#install(s, live);
			this.#sessions.set(s.info.id, s);
			this.#grace(s);
			this.#changed();
			return { ...s.info };
		} catch (cause) {
			if (session && live) await this.#closeLive(session, live).catch(() => {});
			session?.terminal?.dispose();
			throw cause;
		} finally {
			this.#creating--;
		}
	}

	async reconnect(id: string, input: SessionReconnect, requestSignal: AbortSignal) {
		const s = this.#get(id);
		const terminal = this.#getTerminal(s);
		if (!s.socket || s.socket.readyState !== 1 || s.suspending || s.info.state !== 'attached')
			throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
		if (s.live) return;
		if (s.recovery) throw new WorkspaceError('WORKSPACE_SESSION_BUSY', 409);
		const controller = new AbortController();
		const owner = AbortSignal.any([this.signal, requestSignal, controller.signal]);
		const deadline = AbortSignal.timeout(30_000);
		const lifetime = AbortSignal.any([owner, deadline]);
		const socket = s.socket;
		const task = Promise.resolve().then(async () => {
			await s.cleanup;
			lifetime.throwIfAborted();
			const config = await this.#configuration(s.info.connectionId);
			const previous = s.endpoint!;
			if (config.host.toLowerCase() !== previous.host.toLowerCase() || config.port !== previous.port)
				throw new WorkspaceError('WORKSPACE_RECONNECT_TARGET_CHANGED', 409);
			if (
				!input.manual &&
				(config.credentialId !== previous.credentialId ||
					config.credentialUpdatedAt !== previous.credentialUpdatedAt ||
					(config.username && config.username !== previous.username))
			)
				throw new WorkspaceError('WORKSPACE_RECONNECT_CREDENTIAL_CHANGED', 409);
			if (!input.manual && routeIdentity(config) !== previous.routeIdentity)
				throw new WorkspaceError('WORKSPACE_RECONNECT_TARGET_CHANGED', 409);
			const live = await this.#openLive(s, config, input, lifetime, input.manual);
			try {
				const restoring = s.queue.then(async () => {
					lifetime.throwIfAborted();
					const history = terminal.serializer.serialize({ excludeAltBuffer: true, excludeModes: true });
					const fresh = new WorkspaceTerminal(terminal.cols, terminal.rows);
					try {
						await new Promise<void>((resolve) => fresh.write(history + '\x1b[0m\r\n', resolve));
						lifetime.throwIfAborted();
						if (
							s.closed ||
							s.suspending ||
							s.socket !== socket ||
							socket.readyState !== 1 ||
							live.connection.getState().state !== 'connected' ||
							!live.terminal ||
							live.terminal.channel.destroyed
						)
							throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
						terminal.dispose();
						s.terminal = fresh;
						s.generation++;
						this.#install(s, live);
						this.#sendSnapshot(s);
						this.#changed();
					} finally {
						if (s.terminal !== fresh) fresh.dispose();
					}
				});
				// A cancelled transition must not poison the terminal output queue.
				s.queue = restoring.catch(() => {});
				await restoring;
			} catch (cause) {
				if (s.live !== live) await this.#closeLive(s, live).catch(() => {});
				throw cause;
			}
		});
		s.recovery = { controller, task };
		try {
			await task;
		} catch (cause) {
			if (deadline.aborted && !owner.aborted) throw new WorkspaceError('WORKSPACE_RECONNECT_TIMEOUT', 504);
			throw cause;
		} finally {
			s.recovery = undefined;
		}
	}

	async attach(id: string, socket: WebSocket, resume = true) {
		const s = this.#get(id);
		this.#getTerminal(s);
		if (s.info.state === 'suspended' && (!resume || !s.live || s.info.terminal !== 'running'))
			throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
		if (s.suspending || s.socket?.readyState === 1 || s.attaching)
			throw new WorkspaceError('WORKSPACE_ALREADY_ATTACHED', 409);
		clearTimeout(s.timer);
		s.attaching = socket;
		// Subscribe to close before waiting for terminal serialization, including callers that leave immediately.
		socket.once('close', (code) => {
			if (s.attaching === socket) {
				s.attaching = undefined;
				if (!s.closed) {
					if (code === 1000) this.#releaseInBackground(id);
					else this.#grace(s);
				}
				return;
			}
			if (s.socket !== socket) return;
			s.socket = undefined;
			s.recovery?.controller.abort();
			s.live?.terminal?.output.check();
			s.live?.terminal?.directory.release();
			s.live?.terminal?.status.stop();
			if (s.closed || s.suspending || s.info.state === 'suspended') return;
			if (code === 1000) {
				this.#releaseInBackground(id);
				return;
			}
			s.info.state = 'disconnected';
			this.#grace(s);
			this.#changed();
		});
		s.queue = s.queue.then(() => {
			if (s.attaching !== socket) return;
			s.attaching = undefined;
			if (s.closed || socket.readyState !== 1) return;
			if (s.info.state === 'suspended' && (!resume || !s.live || s.info.terminal !== 'running')) {
				socket.close(1008);
				return;
			}
			s.socket = socket;
			s.info.attachmentId = randomUUID();
			s.info.state = 'attached';
			this.#sendSnapshot(s);
			s.live?.terminal?.output.check();
			this.#changed();
		});
		await s.queue;
		if (socket.readyState !== 1) {
			if (!s.closed && !s.suspending && !s.attaching && !s.socket && s.info.state !== 'suspended') this.#grace(s);
			return;
		}
		socket.on('message', (data, binary) => {
			if (s.closed || s.suspending || s.socket !== socket) return;
			let value;
			try {
				value = TerminalInputSchema.parse(JSON.parse(data.toString()));
			} catch {
				socket.close(1008);
				return;
			}
			if (binary) {
				socket.close(1008);
				return;
			}
			if (value.type === 'close') {
				this.#releaseInBackground(id);
				return;
			}
			const live = s.live;
			const terminal = live?.terminal;
			if (!terminal || s.info.terminal !== 'running' || value.generation !== s.generation) return;
			if (value.type === 'input') {
				terminal.directory.noteUserInput();
				if (!terminal.channel.write(value.data)) {
					socket.pause();
					terminal.channel.once('drain', () => socket.resume());
				}
			} else {
				s.queue = s.queue
					.then(() => {
						if (!s.closed && s.live === live) {
							this.#getTerminal(s).resize(value.cols, value.rows);
							terminal.channel.setWindow(value.rows, value.cols, 0, 0);
						}
					})
					.catch(() => {
						this.#closeInBackground(id);
					});
			}
		});
		monitorSocket(socket);
	}

	attachFileSession(id: string, socket: WebSocket): void {
		const s = this.#get(id);
		if (s.info.mode !== 'files') throw new WorkspaceError('WORKSPACE_INVALID_REQUEST', 409);
		if (s.socket) throw new WorkspaceError('WORKSPACE_ALREADY_ATTACHED', 409);
		this.#getLive(s);
		if (socket.readyState !== 1) return;
		clearTimeout(s.timer);
		s.socket = socket;
		socket.once('close', () => {
			if (!s.closed && s.socket === socket) this.#closeInBackground(id);
		});
		socket.on('message', () => socket.close(1008));
		monitorSocket(socket);
		s.info.state = 'attached';
		this.#changed();
	}

	async suspend(id: string, presentation?: WorkspaceSessionPresentation, expected?: { attachmentId?: string }) {
		const s = this.#get(id);
		this.#getTerminal(s);
		this.#checkAttachment(s, expected);
		if (s.info.state === 'suspended') return { ...s.info };
		if (s.attaching || s.suspending) throw new WorkspaceError('WORKSPACE_SESSION_BUSY', 409);
		s.recovery?.controller.abort();
		const live = this.#getLive(s);
		const { terminal } = live;
		if (!terminal) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
		s.suspending = true;
		const previousState = s.info.state;
		this.#setSuspendMark(s, this.#getTerminal(s), true);
		terminal.status.stop();
		clearTimeout(s.timer);
		try {
			await this.transfers.cancelSession(id);
			await live.files.cancelTransfers();
			if (s.live !== live) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
			if (s.closed) throw new WorkspaceError('WORKSPACE_SESSION_NOT_FOUND', 404);
			if (presentation) s.info.presentation = presentation;
			s.info.state = 'suspended';
			terminal.directory.release();
			s.socket?.close(1000);
			s.socket = undefined;
			terminal.output.check();
			this.#changed();
			return { ...s.info };
		} catch (cause) {
			if (!s.closed && s.live === live) {
				// If the consumer disappeared during suspension, preserve the marked session.
				s.info.state = s.socket?.readyState === 1 ? previousState : 'suspended';
				if (s.info.state === 'suspended') {
					terminal.directory.release();
					s.socket?.close(1000);
					s.socket = undefined;
					terminal.output.check();
				}
				this.#changed();
			}
			throw cause;
		} finally {
			s.suspending = false;
		}
	}

	async dispose(): Promise<void> {
		const releases = [...this.#sessions.keys()].map((id) => this.close(id));
		await Promise.allSettled([...releases, ...this.#closing.values()]);
		try {
			await this.transfers.dispose();
		} finally {
			this.#events.removeAllListeners();
		}
	}

	#transferSession(id: string) {
		const session = this.#get(id);
		if (session.suspending || session.info.state === 'suspended')
			throw new WorkspaceError('WORKSPACE_SESSION_SUSPENDED', 409);
		return { session, live: this.#getLive(session) };
	}

	async startFileTransfer(destinationId: string, input: FileTransfer, signal?: AbortSignal) {
		signal?.throwIfAborted();
		const from = this.#transferSession(input.sourceSessionId);
		const to = this.#transferSession(destinationId);
		// Fast root-level conflict check preserves the existing explicit overwrite confirmation.
		if (!input.overwrite) {
			const names = new Set(input.paths.map((path) => path.slice(path.lastIndexOf('/') + 1)));
			if (
				await to.live.files.hasDirectoryMatch(
					input.destination,
					(name, directory) => !directory && names.has(name),
					signal,
				)
			)
				throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
		}
		signal?.throwIfAborted();
		if (from.session.live !== from.live || to.session.live !== to.live)
			throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
		return this.transfers.start(
			{
				kind: input.move ? 'move' : 'copy',
				label: input.paths[0].split('/').pop() ?? '',
				source: from.session.info.name,
				destination: to.session.info.name,
				paths: input.paths,
				destinationPath: input.destination,
				sessionIds: [...new Set([from.session.info.id, to.session.info.id])],
			},
			(progress, overwrite) => {
				const source = this.#transferSession(input.sourceSessionId);
				const destination = this.#transferSession(destinationId);
				return this.#copyFiles(
					source.live,
					destination.live,
					{ ...input, overwrite: input.overwrite || overwrite },
					progress,
				);
			},
			{ retryable: true },
		).task;
	}

	async startSavedFileTransfer(sourceSessionId: string, input: SendFiles, signal: AbortSignal) {
		signal.throwIfAborted();
		const { batchId, targets, paths, destination, method } = input;
		const identity = createHash('sha256')
			.update(JSON.stringify([sourceSessionId, [...targets].sort(), paths, destination, method]))
			.digest('hex');
		const previous = this.transfers.replayBatch(batchId, identity);
		if (previous) return previous;
		const { session } = this.#transferSession(sourceSessionId);
		if (targets.includes(session.info.connectionId)) throw new WorkspaceError('WORKSPACE_TRANSFER_SAME_PATH', 409);
		const catalog = await this.connections.list();
		signal.throwIfAborted();
		this.#transferSession(sourceSessionId);
		const names = new Map(catalog.connections.map(({ id, name }) => [id, name]));
		return this.transfers.startBatch(
			batchId,
			identity,
			targets.map((targetId) => ({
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
					const source = this.#transferSession(sourceSessionId);
					progress.update({ state: 'connecting' });
					const config = await this.#configuration(targetId);
					progress.signal.throwIfAborted();
					const { connection, endpoint } = await this.#dialTransferTarget(config, trust, progress.signal);
					const serverIdentity = fileServerIdentity(endpoint);
					const files = new WorkspaceFiles(connection);
					try {
						progress.signal.throwIfAborted();
						if (trust.hostKeyFingerprint)
							await this.#storage.saveHostKey(
								config.host,
								config.port,
								trust.hostKeyFingerprint,
								progress.signal,
							);
						if (source.session.live !== source.live)
							throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
						await this.#copyFiles(
							source.live,
							{ files, endpoint, serverIdentity },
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

	async #dialTransferTarget(
		config: Connection & { credentialId: string; credentialUpdatedAt: number },
		trust: Pick<SessionCreate, 'hostKeyFingerprint' | 'jumpHostFingerprints'>,
		signal: AbortSignal,
	) {
		// After dialing, the task owns the connection until SFTP and remote staging have drained.
		const pending = new AbortController();
		using cancel = addAbortListener(signal, () => pending.abort(signal.reason));
		signal.throwIfAborted();
		return await this.#dial(config, trust, pending.signal);
	}

	async #copyFiles(
		source: LiveSession,
		target: Pick<LiveSession, 'files' | 'endpoint' | 'serverIdentity'>,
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
						const authentication = endpoint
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

	attachStatus(id: string, socket: WebSocket): void {
		const session = this.#get(id);
		this.#getTerminal(session);
		if (session.suspending || session.info.state !== 'attached')
			throw new WorkspaceError('WORKSPACE_SESSION_SUSPENDED', 409);
		const { terminal } = this.#getLive(session);
		if (!terminal) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
		terminal.status.attach(socket);
	}

	terminalDirectory(id: string) {
		const { directory } = this.sessionFiles(id);
		if (!directory) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST', 409);
		return directory;
	}

	sessionFiles(id: string) {
		const session = this.#get(id);
		if (session.suspending || session.info.state === 'suspended')
			throw new WorkspaceError('WORKSPACE_SESSION_SUSPENDED', 409);
		const live = this.#getLive(session);
		return {
			name: session.info.name,
			files: live.files,
			remote: live.remote,
			directory: live.terminal?.directory,
		};
	}

	files(id: string) {
		return this.sessionFiles(id).files;
	}

	subscribe(fn: () => void) {
		this.#events.on('change', fn);
		return () => {
			this.#events.off('change', fn);
		};
	}
}
