import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
import { PluginHttpError, type PluginContextApi, type PluginViewApi } from 'nexus-terminal/browser';
import { computed, readonly, ref, shallowReactive, shallowReadonly, shallowRef } from 'vue';
import { z } from 'zod';
import { waitForSharedRead } from '../../../../shared/browser/async/wait-for-shared-read.mjs';
import {
	ConnectionCatalogResponseSchema,
	ConnectionTestResponseSchema,
	type ConnectionTestInput,
} from '../shared/connection-http-types.js';
import {
	ConnectionEditorRequestSchema,
	ConnectionInputSchema,
	ConnectionSchema,
	ConnectionsRevisionSchema,
	type Connection,
	type ConnectionCatalog,
	type ConnectionInput,
	type ConnectionEditorRequest,
} from '../shared/connection-types.js';
import type { ConnectionTestResult } from '../shared/ssh-route-types.js';

import type { ConnectionCreateOptions, ConnectionsClientApi } from './connections-client-contract.js';
import { testFailureCode } from './messages.js';

export class ConnectionsClient implements ConnectionsClientApi {
	readonly #catalog = shallowRef<ConnectionCatalog>({ connections: [], tags: [] });
	readonly #requests = ref(0);
	readonly #loaded = ref(false);
	readonly #credentials = shallowRef<CredentialsClientApi>();
	readonly #editor = shallowRef<ConnectionEditorRequest>();
	readonly #desktopOpeners = shallowReactive(new Set<{ open: (id: string) => void }>());
	readonly #desktopOpener = computed(() => [...this.#desktopOpeners].at(-1)?.open);
	readonly catalog = shallowReadonly(this.#catalog);
	readonly loaded = readonly(this.#loaded);
	readonly requests = readonly(this.#requests);
	readonly credentials = shallowReadonly(this.#credentials);
	readonly editorRequest = shallowReadonly(this.#editor);
	readonly desktopAvailable = computed(() => !!this.#desktopOpener.value);
	#subscribed = false;
	#reading: Promise<void> | undefined;
	#revision: number | undefined;
	#snapshotRevision: number | undefined;
	#generation = 0;
	#navigation = 0;

	readonly #context: PluginContextApi;

	constructor(ctx: PluginContextApi) {
		this.#context = ctx;
		ctx.use({ credentials: ['@nexus-terminal/credentials', 'credentials'] }, (scope) => {
			this.#credentials.value = scope.plugin.credentials;
			scope.onDispose(() => {
				this.#credentials.value = undefined;
			});
		});
	}

	openManager(): void {
		this.#context.app.windows.open('main');
	}

	openDesktop(id: string): void {
		this.#context.signal.throwIfAborted();
		this.#desktopOpener.value?.(id);
	}

	registerDesktopOpener(open: (id: string) => void): () => void {
		this.#context.signal.throwIfAborted();
		const registration = { open };
		this.#desktopOpeners.add(registration);
		return () => {
			this.#desktopOpeners.delete(registration);
		};
	}

	async openEditor(input: ConnectionEditorRequest, signal?: AbortSignal): Promise<void> {
		const request = ConnectionEditorRequestSchema.parse(input);
		const navigation = ++this.#navigation;
		await this.refresh(signal);
		this.#context.signal.throwIfAborted();
		signal?.throwIfAborted();
		if (navigation !== this.#navigation) return;
		if (!this.#catalog.value.connections.some(({ id }) => id === request.connectionId))
			throw new Error('CONNECTIONS_NOT_FOUND');

		const previous = this.#editor.value;
		this.#editor.value = request;
		try {
			this.openManager();
		} catch (cause) {
			this.#editor.value = previous;
			throw cause;
		}
	}

	clearEditorRequest(request: ConnectionEditorRequest): void {
		if (this.#editor.value === request) this.#editor.value = undefined;
	}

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
					if (!this.#reading && revision !== this.#snapshotRevision)
						void this.refresh().catch((cause) => this.report(cause, undefined, false));
				},

				unconfirmed: () => {
					if (this.#revision !== undefined) this.#generation++;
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

	async create(input: ConnectionInput, options?: ConnectionCreateOptions): Promise<Connection> {
		const parsed = ConnectionInputSchema.safeParse(input);
		if (!parsed.success)
			throw Object.assign(new Error('CONNECTIONS_INVALID_REQUEST'), { code: 'CONNECTIONS_INVALID_REQUEST' });
		const created = await this.save(parsed.data, undefined, options?.view, options?.signal);
		// 立即同步本地目录，调用方在保存后即可直接基于返回 ID 发起连接。
		this.#catalog.value = {
			...this.#catalog.value,
			connections: [...this.#catalog.value.connections.filter(({ id }) => id !== created.id), created],
		};
		this.#loaded.value = true;
		void this.refresh().catch((cause) => this.report(cause, undefined, false));
		return created;
	}

	save(connection: ConnectionInput, id: string | undefined, view?: PluginViewApi, signal?: AbortSignal) {
		return this.#context.app.tasks.run(
			async (activeSignal) => {
				const result = await this.#context.app.http.json(
					id ? '/connections/' + encodeURIComponent(id) : '/connections',
					ConnectionSchema,
					{
						method: id ? 'PUT' : 'POST',
						signal: activeSignal,
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ connection }),
					},
				);
				activeSignal.throwIfAborted();
				this.#generation++;
				this.#context.app.log.report({ level: 'info', code: 'CONNECTION_SAVED', userVisible: true });
				return result;
			},
			{ view, signal },
		);
	}

	testConnection(input: ConnectionTestInput, { view, signal }: ConnectionCreateOptions = {}) {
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
				await this.#context.app.http.json(path, z.undefined(), { method: 'DELETE', signal });
				signal.throwIfAborted();
				this.#generation++;
				this.#context.app.log.report({ level: 'info', code, userVisible: true });
			},
			{ view },
		);
	}
}
