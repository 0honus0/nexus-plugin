import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import type { CredentialsApi } from '@nexus-terminal/credentials/credentials-api';
import type { SshApi, SshConnectOptions, SshConnectionApi } from '@nexus-terminal/ssh/ssh-api';
import { canUseAsSshJumpHost, type ConnectionInput } from '../shared/connection-types.js';
import {
	SshRouteSchema,
	type ConnectionDialStage,
	type ConnectionTestIssue,
	type TestCredential,
} from '../shared/ssh-route-types.js';
import type { ConnectionSshDialOptions, ConnectionSshDialResult } from './connections-contract.js';
import { ConnectionDialError } from './connections-errors.js';
import type { ConnectionsStorage, HostKeyAcceptance } from './connections-storage.js';
import { guardTunnel, openProxy } from './ssh-proxy.js';

type Target = Pick<ConnectionInput, 'type' | 'host' | 'port' | 'credentialId' | 'route'> & { readonly id?: string };

interface TestOptions {
	readonly credential?: TestCredential;
	readonly rememberJumpHosts?: readonly string[];
}

type Endpoint = Pick<Target, 'host' | 'port' | 'id'>;

export function fingerprint(key: Buffer): string {
	return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/u, '');
}

function issue(stage: ConnectionDialStage, code: string, endpoint?: Endpoint): ConnectionTestIssue {
	return { stage, code, connectionId: endpoint?.id, host: endpoint?.host, port: endpoint?.port };
}

function asDialError(cause: unknown, stage: ConnectionDialStage, endpoint?: Endpoint): ConnectionDialError {
	if (cause instanceof ConnectionDialError) return cause;
	const message = cause instanceof Error && 'code' in cause ? cause.code : (cause as Error | undefined)?.message;
	const code =
		typeof message === 'string' && /^(?:SSH|CONNECTIONS|CREDENTIALS)_[A-Z_]+$/u.test(message)
			? message
			: stage === 'proxy'
				? 'CONNECTIONS_PROXY_FAILED'
				: stage === 'forward'
					? 'CONNECTIONS_FORWARD_FAILED'
					: 'CONNECTIONS_DIAL_FAILED';
	return new ConnectionDialError(issue(stage, code, endpoint), { cause });
}

class RoutedSshConnection implements SshConnectionApi {
	readonly id: string;
	readonly #target: SshConnectionApi;
	readonly #closeRoute: () => Promise<void>;

	constructor(target: SshConnectionApi, closeRoute: () => Promise<void>) {
		this.id = target.id;
		this.#target = target;
		this.#closeRoute = closeRoute;
	}

	getState: SshConnectionApi['getState'] = () => this.#target.getState();

	onStateChange: SshConnectionApi['onStateChange'] = (listener) => this.#target.onStateChange(listener);

	shell: SshConnectionApi['shell'] = (options) => this.#target.shell(options);

	exec: SshConnectionApi['exec'] = (command, options) => this.#target.exec(command, options);

	sftp: SshConnectionApi['sftp'] = () => this.#target.sftp();

	forwardOut: SshConnectionApi['forwardOut'] = (sourceAddress, sourcePort, targetAddress, targetPort) =>
		this.#target.forwardOut(sourceAddress, sourcePort, targetAddress, targetPort);

	close: SshConnectionApi['close'] = () => this.#closeRoute();
}

export class SshRouting {
	constructor(
		private readonly ssh: SshApi,
		private readonly credentials: Pick<CredentialsApi, 'resolve' | 'prepareForUse'>,
		private readonly storage: Pick<ConnectionsStorage, 'get' | 'hostKey' | 'rememberHostKeys'>,
		private readonly signal: AbortSignal,
	) {}

	async dial(
		target: Target,
		options: ConnectionSshDialOptions,
		test?: TestOptions,
	): Promise<ConnectionSshDialResult> {
		const signal = options.signal ? AbortSignal.any([this.signal, options.signal]) : this.signal;
		signal.throwIfAborted();
		const parsedRoute = SshRouteSchema.safeParse(target.route ?? { kind: 'direct' });
		if (target.type !== 'ssh' || !parsedRoute.success)
			throw new ConnectionDialError(issue('route', 'CONNECTIONS_SSH_ROUTE_UNSUPPORTED', target));
		const route = parsedRoute.data;
		const { keepaliveCountMax, keepaliveInterval, readyTimeout = 20000 } = options;
		const resources: Array<() => void | Promise<void>> = [];
		const remember: HostKeyAcceptance[] = [];
		let pending: AbortController | undefined;
		let closing: Promise<void> | undefined;
		let stopListening: (() => void) | undefined;
		let socket: SshConnectOptions['sock'];

		const close = () => {
			pending?.abort(signal.reason);
			return (closing ??= Promise.resolve().then(async () => {
				cancel[Symbol.dispose]();
				stopListening?.();
				for (const dispose of resources.reverse()) {
					try {
						await dispose();
					} catch {
						// Each upstream resource still needs to close if teardown of one hop fails.
					}
				}
			}));
		};

		const cancel = addAbortListener(signal, () => void close());

		const connect = async (
			endpoint: Endpoint,
			stage: 'jump' | 'target',
			credentialId: string | null,
			verify: ConnectionSshDialOptions['hostVerifier'],
			transient?: TestCredential,
		) => {
			const auth = transient
				? this.credentials.prepareForUse({ name: 'SSH test', ...transient })
				: await this.#resolve(credentialId, stage, endpoint);
			signal.throwIfAborted();
			const phase = new AbortController();
			pending = phase;
			try {
				const connection = await this.ssh.connect({
					host: endpoint.host.replace(/^\[|\]$/gu, ''),
					port: endpoint.port,
					sock: socket,
					username: auth.username,
					...(auth.type === 'password'
						? { password: auth.password }
						: {
								privateKey: auth.privateKey,
								passphrase: auth.passphrase ?? undefined,
							}),
					keepaliveInterval,
					keepaliveCountMax,
					readyTimeout,
					signal: phase.signal,
					hostVerifier: verify,
				});
				if (signal.aborted) {
					await connection.close();
					signal.throwIfAborted();
				}
				resources.push(() => connection.close());
				return { connection, username: auth.username };
			} finally {
				pending = undefined;
			}
		};

		let stage: ConnectionDialStage = 'route';
		let endpoint: Endpoint = target;
		try {
			if (route.kind === 'proxy') {
				stage = 'proxy';
				endpoint = route;
				const auth = route.credentialId ? await this.#resolve(route.credentialId, stage, route) : undefined;
				if (auth && auth.type !== 'password')
					throw new ConnectionDialError(issue(stage, 'CONNECTIONS_PROXY_CREDENTIAL_INVALID', route));
				const timeout = AbortSignal.timeout(readyTimeout);
				try {
					socket = await openProxy(route, target, auth, AbortSignal.any([signal, timeout]));
				} catch (cause) {
					if (timeout.aborted && !signal.aborted)
						throw new ConnectionDialError(issue(stage, 'CONNECTIONS_PROXY_TIMEOUT', route), { cause });
					throw cause;
				}
				const transport = socket;
				if (signal.aborted) transport.destroy();
				signal.throwIfAborted();
				resources.push(() => {
					transport.destroy();
				});
			}

			if (route.kind === 'jump') {
				if (target.id && route.connectionIds.includes(target.id))
					throw new ConnectionDialError(issue('route', 'CONNECTIONS_JUMP_INVALID', target));
				const hops = await Promise.all(
					route.connectionIds.map(async (id) => {
						const hop = await this.storage.get(id);
						if (!hop || !canUseAsSshJumpHost(hop))
							throw new ConnectionDialError({
								stage: 'route',
								code: 'CONNECTIONS_JUMP_INVALID',
								connectionId: id,
							});
						return hop;
					}),
				);
				for (const [index, hop] of hops.entries()) {
					stage = 'jump';
					endpoint = hop;
					const previous = await this.storage.hostKey(hop);
					const allowed = options.jumpHostFingerprints?.[hop.id];
					const expected = allowed ?? previous;
					let observed: string | undefined;
					let jump: SshConnectionApi;
					try {
						({ connection: jump } = await connect(hop, stage, hop.credentialId, (key) => {
							observed = fingerprint(key);
							return observed === expected;
						}));
					} catch (cause) {
						if (observed && observed !== expected)
							throw new ConnectionDialError(
								{
									...issue(
										stage,
										expected
											? 'CONNECTIONS_JUMP_HOST_KEY_CHANGED'
											: 'CONNECTIONS_JUMP_HOST_KEY_CONFIRM',
										hop,
									),
									fingerprint: observed,
									previousFingerprint: expected,
								},
								{ cause },
							);
						throw cause;
					}
					if (observed && observed === allowed && test?.rememberJumpHosts?.includes(hop.id))
						remember.push({ hop, observed, previous });

					stage = 'forward';
					const next = hops[index + 1] ?? target;
					const timeout = AbortSignal.timeout(readyTimeout);
					using expire = addAbortListener(timeout, () => void close());
					try {
						socket = guardTunnel(
							await jump.forwardOut('127.0.0.1', 0, next.host.replace(/^\[|\]$/gu, ''), next.port),
						);
					} catch (cause) {
						if (timeout.aborted && !signal.aborted)
							throw new ConnectionDialError(issue(stage, 'CONNECTIONS_FORWARD_TIMEOUT', hop), { cause });
						throw cause;
					}
					const transport = socket;
					if (signal.aborted || timeout.aborted) transport.destroy();
					signal.throwIfAborted();
					timeout.throwIfAborted();
					resources.push(() => {
						transport.destroy();
					});
				}
			}

			stage = 'target';
			endpoint = target;
			const { connection, username } = await connect(
				target,
				stage,
				target.credentialId,
				options.hostVerifier,
				test?.credential,
			);
			const targetLifetime = remember.length ? new AbortController() : undefined;
			stopListening = connection.onStateChange(({ state }) => {
				if (state !== 'connected')
					targetLifetime?.abort(new ConnectionDialError(issue('target', 'SSH_CONNECTION_CLOSED', target)));
				if (state === 'closed' || state === 'failed') void close();
			});
			if (connection.getState().state !== 'connected')
				throw new ConnectionDialError(issue(stage, 'SSH_CONNECTION_CLOSED', target));
			if (targetLifetime) {
				stage = 'jump';
				await this.storage.rememberHostKeys(remember, AbortSignal.any([signal, targetLifetime.signal]));
				targetLifetime.signal.throwIfAborted();
			}
			signal.throwIfAborted();
			return { username, connection: new RoutedSshConnection(connection, close) };
		} catch (cause) {
			await close();
			signal.throwIfAborted();
			throw asDialError(cause, stage, endpoint);
		}
	}

	async #resolve(id: string | null, stage: ConnectionDialStage, endpoint: Endpoint) {
		if (!id) throw new ConnectionDialError(issue(stage, 'CONNECTIONS_CREDENTIAL_REQUIRED', endpoint));
		try {
			return await this.credentials.resolve(id);
		} catch (cause) {
			throw asDialError(cause, stage, endpoint);
		}
	}
}
