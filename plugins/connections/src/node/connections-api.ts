import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import type { CredentialsApi } from '@nexus-terminal/credentials/credentials-api';
import type { SshApi } from '@nexus-terminal/ssh/ssh-api';
import type { PluginDatabaseApi } from 'nexus-terminal/node';
import { WriteQueue } from '../../../../shared/node/async/write-queue.mjs';
import type { ConnectionTestInput } from '../shared/connection-http-types.js';
import {
	ConnectionInputSchema,
	type Connection,
	type ConnectionCatalog,
	type ConnectionInput,
} from '../shared/connection-types.js';
import type { ConnectionTestResult } from '../shared/ssh-route-types.js';
import { ConnectionDialError, ConnectionError } from './connections-errors.js';
import { ConnectionsStorage } from './connections-storage.js';
import { guardTunnel } from './ssh-proxy.js';
import { fingerprint, SshRouting } from './ssh-routing.js';

import type {
	ConnectionsApi,
	ConnectionSshDialOptions,
	ConnectionSshDialResult,
	TrustedSshDialOptions,
	TrustedSshDialResult,
} from './connections-contract.js';

const portTestErrors = new Map([
	['ECONNREFUSED', 'CONNECTIONS_PORT_REFUSED'],
	['ENOTFOUND', 'CONNECTIONS_HOST_LOOKUP_FAILED'],
	['EAI_AGAIN', 'CONNECTIONS_HOST_LOOKUP_FAILED'],
	['ETIMEDOUT', 'CONNECTIONS_PORT_TIMEOUT'],
	['ENETUNREACH', 'CONNECTIONS_HOST_UNREACHABLE'],
	['EHOSTUNREACH', 'CONNECTIONS_HOST_UNREACHABLE'],
]);

async function testPort(
	{ host, port }: Pick<ConnectionInput, 'host' | 'port'>,
	signal: AbortSignal,
): Promise<ConnectionTestResult> {
	const address = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
	if (!address) return { ok: false, issue: { stage: 'target', code: 'CONNECTIONS_INVALID_REQUEST', host, port } };
	const timeout = AbortSignal.timeout(5_000);
	const start = performance.now();
	const socket = guardTunnel(connect({ host: address, port }));
	try {
		await once(socket, 'connect', { signal: AbortSignal.any([signal, timeout]) });
		signal.throwIfAborted();
		return { ok: true, durationMs: Math.round(performance.now() - start) };
	} catch (cause) {
		signal.throwIfAborted();
		const error = cause instanceof Error && 'code' in cause ? String(cause.code) : '';
		const code = timeout.aborted
			? 'CONNECTIONS_PORT_TIMEOUT'
			: (portTestErrors.get(error) ?? 'CONNECTIONS_PORT_PROBE_FAILED');
		return { ok: false, issue: { stage: 'target', code, host, port } };
	} finally {
		socket.destroy();
	}
}

export class Connections implements ConnectionsApi {
	#revision = 0;
	#catalogRead: Promise<ConnectionCatalog> | undefined;
	readonly #writes = new WriteQueue();

	readonly #storage: ConnectionsStorage;
	readonly #credentials: CredentialsApi;
	readonly #signal: AbortSignal;
	readonly #publish: (revision: number) => void;
	readonly #routing: SshRouting;

	constructor(
		database: PluginDatabaseApi,
		credentials: CredentialsApi,
		signal: AbortSignal,
		publish: (revision: number) => void,
		ssh: SshApi,
	) {
		this.#storage = new ConnectionsStorage(database);
		this.#credentials = credentials;
		this.#signal = signal;
		this.#publish = publish;
		this.#routing = new SshRouting(ssh, credentials, this.#storage, signal);
	}

	async list(): Promise<ConnectionCatalog> {
		this.#signal.throwIfAborted();
		const catalog = await this.#storage.list();
		this.#signal.throwIfAborted();
		return catalog;
	}

	async listWithRevision() {
		this.#signal.throwIfAborted();
		const revision = this.#revision;
		const read = (this.#catalogRead ??= this.list());
		try {
			const catalog = await read;
			this.#signal.throwIfAborted();
			return { ...catalog, revision };
		} finally {
			if (this.#catalogRead === read) this.#catalogRead = undefined;
		}
	}

	async get(id: string): Promise<Connection | undefined> {
		this.#signal.throwIfAborted();
		const value = await this.#storage.get(id);
		this.#signal.throwIfAborted();
		return value;
	}

	dialSsh(connection: Connection, options: ConnectionSshDialOptions): Promise<ConnectionSshDialResult> {
		return this.#routing.dial(connection, options);
	}

	async dialTrustedSsh(
		target: Connection,
		{ signal: request, hostKeyFingerprint, previousFingerprint, ...options }: TrustedSshDialOptions,
	): Promise<TrustedSshDialResult> {
		const signal = request ? AbortSignal.any([request, this.#signal]) : this.#signal;
		signal.throwIfAborted();
		const previous = await this.#storage.hostKey(target, 'target');
		signal.throwIfAborted();
		const trusted = previousFingerprint ?? previous;
		const expected = hostKeyFingerprint ?? trusted;
		let hostKey: Buffer | undefined;
		let observed: string | undefined;
		let opened: ConnectionSshDialResult | undefined;
		try {
			opened = await this.dialSsh(target, {
				...options,
				signal,

				hostVerifier(key) {
					observed = fingerprint(key);
					if (observed !== expected) return false;
					hostKey = Buffer.from(key);
					return true;
				},
			});
			signal.throwIfAborted();
			if (!hostKey || !observed || observed !== expected)
				throw new ConnectionError('CONNECTIONS_INVALID_REQUEST');
			if (hostKeyFingerprint && observed !== previous)
				await this.#storage.rememberHostKeys([{ hop: target, observed, previous }], signal, 'target');
			signal.throwIfAborted();
			return { ...opened, hostKey, fingerprint: observed };
		} catch (cause) {
			await opened?.connection.close().catch(() => {});
			signal.throwIfAborted();
			if (observed && observed !== expected)
				throw new ConnectionDialError(
					{
						stage: 'target',
						code: trusted ? 'CONNECTIONS_TARGET_HOST_KEY_CHANGED' : 'CONNECTIONS_TARGET_HOST_KEY_CONFIRM',
						connectionId: target.id,
						host: target.host,
						port: target.port,
						fingerprint: observed,
						previousFingerprint: trusted,
					},
					{ cause },
				);
			throw cause;
		}
	}

	testConnection(input: ConnectionTestInput, request: AbortSignal): Promise<ConnectionTestResult> {
		const signal = AbortSignal.any([request, this.#signal]);
		signal.throwIfAborted();
		return input.connection.type === 'ssh' ? this.#testSsh(input, signal) : testPort(input.connection, signal);
	}

	async #testSsh(input: ConnectionTestInput, signal: AbortSignal): Promise<ConnectionTestResult> {
		const {
			connection,
			connectionId: id,
			credential,
			targetFingerprint,
			jumpHostFingerprints,
			rememberJumpHosts,
		} = input;
		const trusted = id
			? await this.#storage.hostKey({ id, host: connection.host, port: connection.port }, 'target')
			: undefined;
		const expected = targetFingerprint ?? trusted;
		signal.throwIfAborted();
		const start = performance.now();
		let observed: string | undefined;
		try {
			const opened = await this.#routing.dial(
				{ ...connection, id },
				{
					signal,
					jumpHostFingerprints,

					hostVerifier(key) {
						observed = fingerprint(key);
						return observed === expected;
					},
				},
				{ credential, rememberJumpHosts },
			);
			const durationMs = Math.round(performance.now() - start);
			await opened.connection.close();
			signal.throwIfAborted();
			return { ok: true, durationMs };
		} catch (cause) {
			signal.throwIfAborted();
			if (!(cause instanceof ConnectionDialError)) throw cause;
			if (cause.stage === 'target' && cause.code === 'SSH_HOST_KEY_REJECTED' && observed) {
				return {
					ok: false,
					issue: {
						...cause.issue,
						code: expected ? 'CONNECTIONS_TARGET_HOST_KEY_CHANGED' : 'CONNECTIONS_TARGET_HOST_KEY_CONFIRM',
						fingerprint: observed,
						previousFingerprint: expected,
					},
				};
			}
			return { ok: false, issue: cause.issue };
		}
	}

	create(input: ConnectionInput, signal?: AbortSignal): Promise<Connection> {
		return this.#save(randomUUID(), input, false, signal);
	}

	update(id: string, input: ConnectionInput, signal?: AbortSignal): Promise<Connection> {
		return this.#save(id, input, true, signal);
	}

	remove(id: string, signal?: AbortSignal): Promise<void> {
		const lifetime = signal ? AbortSignal.any([this.#signal, signal]) : this.#signal;
		return this.#write(lifetime, async () => {
			await this.#withReferences(
				id,
				null,
				null,
				async () => {
					if (!(await this.#storage.remove(id, lifetime))) throw new ConnectionError('CONNECTIONS_NOT_FOUND');
				},
				lifetime,
			);
		});
	}

	async removeTag(id: string, signal?: AbortSignal): Promise<void> {
		this.#assertActive(signal);
		const lifetime = signal ? AbortSignal.any([this.#signal, signal]) : this.#signal;
		if (!(await this.#storage.removeTag(id, lifetime))) throw new ConnectionError('CONNECTIONS_TAG_NOT_FOUND');
		this.#changed();
	}

	#save(id: string, input: ConnectionInput, updating: boolean, signal?: AbortSignal): Promise<Connection> {
		const lifetime = signal ? AbortSignal.any([this.#signal, signal]) : this.#signal;
		return this.#write(lifetime, async () => {
			if (updating && !(await this.#storage.exists(id))) throw new ConnectionError('CONNECTIONS_NOT_FOUND');
			const parsed = ConnectionInputSchema.safeParse(input);
			if (!parsed.success) throw new ConnectionError('CONNECTIONS_INVALID_REQUEST');
			const route = parsed.data.route;
			const proxyId = route?.kind === 'proxy' ? route.credentialId : null;
			return this.#withReferences(
				id,
				parsed.data.credentialId,
				proxyId,
				async () => {
					if (proxyId && (await this.#credentials.get(proxyId))?.type !== 'password')
						throw new ConnectionError('CONNECTIONS_PROXY_CREDENTIAL_INVALID');
					const result = await this.#storage.save(id, parsed.data, updating, lifetime);
					if (!result) throw new ConnectionError('CONNECTIONS_NOT_FOUND');
					return result;
				},
				lifetime,
			);
		});
	}

	async #withReferences<Result>(
		id: string,
		credentialId: string | null,
		proxyId: string | null,
		save: () => Promise<Result>,
		signal: AbortSignal,
	): Promise<Result> {
		let committed = false;
		try {
			return await this.#credentials.withReferences(
				'@nexus-terminal/connections',
				[
					{ key: id, credentialId },
					{ key: id + '/proxy', credentialId: proxyId },
				],
				async () => {
					const result = await save();
					committed = true;
					return result;
				},
				signal,
			);
		} finally {
			// The connection transaction can commit before the credential store finishes pruning references.
			if (committed) this.#changed();
		}
	}

	#write<Result>(signal: AbortSignal, operation: () => Promise<Result>): Promise<Result> {
		try {
			signal.throwIfAborted();
			// A reference callback must fail before joining our queue, which may be waiting for credentials.
			this.#credentials.assertWriteAllowed();
		} catch (cause) {
			return Promise.reject(cause);
		}
		return this.#writes.run(signal, operation);
	}

	#assertActive(signal?: AbortSignal): void {
		this.#signal.throwIfAborted();
		signal?.throwIfAborted();
	}

	#changed(): void {
		this.#catalogRead = undefined;
		const revision = ++this.#revision;
		if (!this.#signal.aborted) this.#publish(revision);
	}
}
