import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
import { PluginHttpError, type PluginContextApi, type PluginViewApi } from 'nexus-terminal/browser';
import {
	computed,
	defineComponent,
	h,
	markRaw,
	onScopeDispose,
	provide,
	readonly,
	ref,
	shallowReadonly,
	shallowRef,
	type PropType,
} from 'vue';
import { z } from 'zod';
import { readWithRetry } from '../../../../shared/browser/async/read-with-retry.mjs';
import { waitForSharedRead } from '../../../../shared/browser/async/wait-for-shared-read.mjs';
import {
	ConnectionCatalogResponseSchema,
	ConnectionTestResponseSchema,
	type ConnectionSaveInput,
	type ConnectionTestInput,
} from '../shared/connection-http-types.js';
import {
	ConnectionInputSchema,
	ConnectionSchema,
	ConnectionsRevisionSchema,
	type Connection,
	type ConnectionCatalog,
	type ConnectionInput,
} from '../shared/connection-types.js';
import type { ConnectionTestResult } from '../shared/ssh-route-types.js';

import type { BatchRow } from './connection-batch.js';
import { credentialTarget } from './credential-target.js';
import { acceptsCredential } from './credential-selection.js';
import { connectionsKey } from './connections-view.js';
import type {
	Connection as ConnectionSummary,
	NewConnection,
	ConnectionCreateOptions,
	ConnectionsClientApi,
	ConnectionEditorProps,
	ConnectionEditorEvents,
} from './connections-client-contract.js';
import { testFailureCode } from './messages.js';

function createRequestId(): string {
	if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();

	// getRandomValues is also available on plain HTTP origins.
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	bytes[6] = (bytes[6]! & 0x0f) | 0x40;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
	return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export class ConnectionsClient {
	readonly #catalog = shallowRef<ConnectionCatalog>({ connections: [], tags: [] });
	readonly #requests = ref(0);
	readonly #loaded = ref(false);
	readonly #pendingCreates = new WeakMap<object, { payload: string; id: string }>();
	readonly #credentials = shallowRef<CredentialsClientApi>();
	readonly catalog = shallowReadonly(this.#catalog);
	readonly loaded = readonly(this.#loaded);
	readonly requests = readonly(this.#requests);
	readonly credentials = shallowReadonly(this.#credentials);
	#subscribed = false;
	#reading: Promise<void> | undefined;
	#revision: number | undefined;
	#snapshotRevision: number | undefined;
	#generation = 0;

	readonly #context: PluginContextApi;

	constructor(ctx: PluginContextApi) {
		this.#context = ctx;
		ctx.use({ credentials: ['@nexus-terminal/credentials', 'credentials'] }, (scope) => {
			scope.signal.throwIfAborted();
			const credentials = scope.plugin.credentials;
			this.#credentials.value = credentials;
			if (!credentials.loaded.value)
				void credentials.refresh(scope.signal).catch((cause) => this.report(cause, scope.signal, false));
			scope.signal.addEventListener(
				'abort',
				() => {
					if (this.#credentials.value === credentials) this.#credentials.value = undefined;
				},
				{ once: true },
			);
		});
	}

	readonly editor = markRaw(
		defineComponent<ConnectionEditorProps, ConnectionEditorEvents>(
			({ view, connectionId, signal: owner }, { emit }) => {
				provide(connectionsKey, this);
				const lifetime = new AbortController();
				const signal = AbortSignal.any([
					this.#context.signal,
					view.signal,
					lifetime.signal,
					...(owner ? [owner] : []),
				]);
				const current = shallowRef<{
					editor: (typeof import('./ConnectionEditor.vue'))['default'];
					connection: Connection;
				}>();
				onScopeDispose(() => lifetime.abort());

				const finish = (saved?: Connection) => {
					if (lifetime.signal.aborted) return;
					lifetime.abort();
					current.value = undefined;
					emit('finish', saved && this.#summary(saved));
				};

				signal.addEventListener('abort', () => finish(), { once: true });

				const load = async () => {
					if (signal.aborted) return finish();
					const [module] = await Promise.all([
						waitForSharedRead(
							import('./ConnectionEditor.vue'),
							AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
						),
						this.refresh(signal),
					]);
					if (signal.aborted) return;
					const connection = this.#catalog.value.connections.find(({ id }) => id === connectionId);
					if (!connection) throw new Error('CONNECTIONS_NOT_FOUND');
					current.value = { editor: module.default, connection };
				};

				void load().catch((cause) => {
					this.report(cause, signal);
					finish();
				});
				return () =>
					current.value
						? h(current.value.editor, {
								connection: current.value.connection,
								signal,
								view,

								onClose: () => finish(),

								onSaved: finish,
							})
						: null;
			},
			{
				name: 'ConnectionEditor',
				inheritAttrs: false,
				props: {
					connectionId: { type: String, required: true },
					view: { type: Object as PropType<ConnectionEditorProps['view']>, required: true },
					signal: Object as PropType<AbortSignal>,
				},
				emits: ['finish'],
			},
		),
	);

	readonly #profiles = computed(() => new Map(this.#catalog.value.connections.map((item) => [item.id, item])));
	readonly #methods = computed(() => {
		const credentials = this.#credentials.value;
		return credentials?.loaded.value
			? new Map(credentials.items.value.map(({ id, type }) => [id, type]))
			: undefined;
	});

	#summary(profile: Connection): ConnectionSummary {
		const { id, type, name, host, port, tags, updatedAt } = profile;
		return Object.freeze({
			id,
			type,
			name,
			host,
			port,
			tags: Object.freeze([...tags]),
			updatedAt,
			credentialTarget: credentialTarget(profile, this.#profiles.value, this.#methods.value),
		});
	}

	readonly service: ConnectionsClientApi = {
		catalog: computed(() =>
			Object.freeze({
				connections: Object.freeze(this.#catalog.value.connections.map((profile) => this.#summary(profile))),
			}),
		),
		loaded: this.loaded,
		editor: this.editor,
		refresh: this.refresh.bind(this),
		create: this.create.bind(this),
	};

	async refresh(signal?: AbortSignal): Promise<void> {
		this.#context.signal.throwIfAborted();
		signal?.throwIfAborted();

		const reading = (this.#reading ??= Promise.resolve()
			.then(() => this.#read())
			.finally(() => {
				this.#reading = undefined;
			})
			.then(() => {
				if (this.#revision !== undefined && (this.#snapshotRevision ?? -1) < this.#revision)
					return this.refresh();
			}));
		return waitForSharedRead(reading, signal);
	}

	async #read(): Promise<void> {
		const signal = AbortSignal.any([this.#context.signal, AbortSignal.timeout(5_000)]);
		signal.throwIfAborted();
		if (!this.#subscribed) {
			this.#context.app.state.subscribe('connections', ConnectionsRevisionSchema, {
				updated: ({ revision }) => {
					this.#revision = revision;
					if (this.#reading || revision === this.#snapshotRevision) return;
					if (this.#loaded.value) {
						const { app, signal } = this.#context;
						void readWithRetry(app.log, signal, 'CONNECTIONS_CATALOG_UNAVAILABLE', () =>
							this.refresh(signal),
						);
					} else {
						void this.refresh().catch((cause) => this.report(cause, undefined, false));
					}
				},

				unconfirmed: () => {
					this.#generation++;
					this.#revision = undefined;
					this.#snapshotRevision = undefined;
				},
			});
			this.#subscribed = true;
		}
		this.#requests.value++;
		try {
			for (;;) {
				const generation = this.#generation;
				const { revision, ...catalog } = await this.#context.app.http.json(
					'/catalog',
					ConnectionCatalogResponseSchema,
					{ signal },
				);
				signal.throwIfAborted();
				if (generation !== this.#generation || (this.#revision !== undefined && revision < this.#revision))
					continue;
				this.#snapshotRevision = revision;
				this.#catalog.value = catalog;
				this.#loaded.value = true;
				return;
			}
		} finally {
			this.#requests.value--;
		}
	}

	report(cause: unknown, signal?: AbortSignal, userVisible = true): void {
		if (this.#context.signal.aborted || signal?.aborted) return;
		const code =
			cause instanceof PluginHttpError
				? cause.code
				: cause instanceof Error && /^(?:CONNECTIONS|CREDENTIALS)_[A-Z_]+$/u.test(cause.message)
					? cause.message
					: 'CONNECTIONS_OPERATION_FAILED';
		this.#context.app.log.report({ level: 'error', code, userVisible });
	}

	reportTest(
		connection: Pick<ConnectionInput, 'type' | 'name'>,
		result: ConnectionTestResult,
		signal: AbortSignal,
	): void {
		if (this.#context.signal.aborted || signal.aborted) return;
		if (result.ok) {
			this.#context.app.log.report({
				level: 'info',
				code: connection.type === 'ssh' ? 'CONNECTION_TEST_SUCCEEDED' : 'CONNECTION_PORT_REACHABLE',
				params: { name: connection.name, protocol: connection.type.toUpperCase(), ms: result.durationMs },
				userVisible: true,
			});
		} else if (!result.issue.fingerprint) {
			this.#context.app.log.report({
				level: 'error',
				code: testFailureCode(result.issue.code),
				params: { name: connection.name, cause: result.issue.code },
				userVisible: true,
			});
		}
	}

	async create(input: NewConnection, options?: ConnectionCreateOptions): Promise<ConnectionSummary | undefined> {
		this.#context.signal.throwIfAborted();
		options?.view?.signal.throwIfAborted();
		options?.signal?.throwIfAborted();
		const parsed = ConnectionInputSchema.safeParse(input);
		const inlineCredential = options?.inlineCredential;
		if (
			!parsed.success ||
			parsed.data.route ||
			(inlineCredential &&
				(parsed.data.credentialId || !acceptsCredential(parsed.data.type, inlineCredential.type)))
		)
			throw Object.assign(new Error('CONNECTIONS_INVALID_REQUEST'), { code: 'CONNECTIONS_INVALID_REQUEST' });
		const saved = await this.save(parsed.data, undefined, options?.view, options?.signal, { inlineCredential });
		return saved && this.#summary(saved);
	}

	async saveBatch(
		rows: readonly BatchRow[],
		view: PluginViewApi,
		signal: AbortSignal,
		saved: (index: number) => void,
	) {
		const active = AbortSignal.any([this.#context.signal, view.signal, signal]);
		active.throwIfAborted();
		if (rows.some((row) => row.existing)) {
			await this.refresh(active);
			for (const { existing } of rows) {
				if (existing && this.#profiles.value.get(existing.id)?.updatedAt !== existing.updatedAt)
					throw new Error('CONNECTIONS_EDIT_CHANGED');
			}
		}
		const created = new Map<number, string>();
		// Import the direct targets before any rows referring to them. The
		// only IDs eligible for a jump are those returned by this import.
		const order = Array.from(rows.entries()).sort(([, a], [, b]) => Number(!!a.jumps) - Number(!!b.jumps));
		try {
			for (const [index, { input, existing, jumps }] of order) {
				active.throwIfAborted();
				const connection = jumps
					? {
							...input,
							route: {
								kind: 'jump' as const,
								connectionIds: jumps.map((number) => {
									const id = created.get(number);
									if (!id) throw new Error('CONNECTIONS_JUMP_INVALID');
									return id;
								}),
							},
						}
					: input;
				const result = await this.save(connection, existing?.id, view, active, {
					expectedUpdatedAt: existing?.updatedAt,
					batch: true,
				});
				active.throwIfAborted();
				if (!result) throw new Error('CONNECTIONS_OPERATION_FAILED');
				created.set(index + 1, result.id);
				saved(index);
			}
		} finally {
			if (!this.#context.signal.aborted)
				void this.refresh().catch((cause) => this.report(cause, undefined, false));
		}
		if (!active.aborted)
			this.#context.app.log.report({
				level: 'info',
				code: 'CONNECTIONS_BATCH_SAVED',
				params: { count: rows.length },
				userVisible: true,
			});
	}

	save(
		connection: ConnectionInput,
		id: string | undefined,
		view?: PluginViewApi,
		signal?: AbortSignal,
		options?: Pick<ConnectionSaveInput, 'inlineCredential' | 'expectedUpdatedAt'> & { batch?: boolean },
	) {
		return this.#context.app.tasks.run(
			async (activeSignal) => {
				// Preserve the creation ID after an uncertain response. Edits and
				// explicit creates after a successful save remain independent.
				const owner = signal ?? view ?? connection;
				let pending;
				if (!id) {
					const payload = JSON.stringify(connection);
					pending = this.#pendingCreates.get(owner);
					if (pending?.payload !== payload) {
						pending = { payload, id: createRequestId() };
						this.#pendingCreates.set(owner, pending);
					}
				}
				const atDispatch = this.#catalog.value;
				let result: Connection;
				try {
					result = await this.#context.app.http.json(
						id ? '/connections/' + encodeURIComponent(id) : '/connections',
						ConnectionSchema,
						{
							method: id ? 'PUT' : 'POST',
							signal: AbortSignal.any([activeSignal, AbortSignal.timeout(15_000)]),
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify({
								connection,
								requestId: pending?.id,
								inlineCredential: options?.inlineCredential,
								expectedUpdatedAt: options?.expectedUpdatedAt,
							} satisfies ConnectionSaveInput),
						},
					);
				} catch (cause) {
					activeSignal.throwIfAborted();
					if (!options?.inlineCredential || (cause instanceof PluginHttpError && cause.status < 500))
						throw cause;
					// The server may have committed the secret. End this submission
					// and reload the two snapshots without replaying the write.
					this.report(
						cause instanceof PluginHttpError && cause.code === 'CONNECTIONS_SAVE_PENDING'
							? cause
							: new Error('CONNECTIONS_INLINE_CREDENTIAL_UNCERTAIN'),
						activeSignal,
					);
					void Promise.allSettled([this.refresh(), this.#credentials.value?.refresh(this.#context.signal)]);
					return undefined;
				}
				activeSignal.throwIfAborted();
				if (pending && this.#pendingCreates.get(owner) === pending) this.#pendingCreates.delete(owner);
				this.#generation++;
				// A confirmed catalog read can overtake this receipt. Return the saved
				// result to its caller, but never undo a later edit or restore a deleted row.
				const catalog = this.#catalog.value;
				const index = catalog.connections.findIndex(({ id }) => id === result.id);
				const current = catalog.connections[index];
				const superseded = current
					? current.updatedAt > result.updatedAt ||
						(catalog !== atDispatch && current.createdAt !== result.createdAt)
					: id !== undefined && atDispatch.connections.some((entry) => entry.id === id);
				if (!superseded) {
					const connections = [...catalog.connections];
					if (index < 0) connections.push(result);
					else connections[index] = result;
					this.#catalog.value = { ...catalog, connections };
				}
				if (options?.batch) return result;
				void this.refresh().catch((cause) => this.report(cause, undefined, false));
				// The inline commit publishes a separate credential revision. Do not
				// send the caller back to the editor because of a stale snapshot.
				const credentials = this.#credentials.value;
				if (
					options?.inlineCredential &&
					credentials?.loaded.value &&
					result.credentialId &&
					!this.#methods.value?.has(result.credentialId)
				) {
					await credentials.refresh(activeSignal).catch((cause) => this.report(cause, activeSignal, false));
					activeSignal.throwIfAborted();
				}
				this.#context.app.log.report({ level: 'info', code: 'CONNECTION_SAVED', userVisible: true });
				return result;
			},
			{ view, signal },
		);
	}

	testConnection(
		input: ConnectionTestInput,
		{ view, signal }: Pick<ConnectionCreateOptions, 'view' | 'signal'> = {},
	) {
		return this.#context.app.tasks.run(
			async (active) =>
				(
					await this.#context.app.http.json('/connections/test', ConnectionTestResponseSchema, {
						method: 'POST',
						signal: active,
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(input),
					})
				).result,
			{ view, signal },
		);
	}

	remove(id: string, view: PluginViewApi) {
		return this.#delete('/connections/' + encodeURIComponent(id), 'CONNECTION_DELETED', view);
	}

	removeTag(id: string, view: PluginViewApi) {
		return this.#delete('/tags/' + encodeURIComponent(id), 'CONNECTION_TAG_DELETED', view);
	}

	#delete(path: string, code: string, view: PluginViewApi) {
		return this.#context.app.tasks.run(
			async (signal) => {
				await this.#context.app.http.json(path, z.undefined(), {
					method: 'DELETE',
					signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
				});
				signal.throwIfAborted();
				this.#generation++;
				this.#context.app.log.report({ level: 'info', code, userVisible: true });
			},
			{ view },
		);
	}
}
