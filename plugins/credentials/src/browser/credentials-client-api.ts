import { CredentialCreateRequestSchema } from '../shared/credentials-http-types.js';
import type { CredentialCreation } from './credential-creation.js';
import { PluginHttpError, type PluginContextApi, type PluginViewApi } from 'nexus-terminal/browser';
import { computed, defineComponent, h, markRaw, readonly, ref, shallowRef, type PropType } from 'vue';
import { z } from 'zod';

import { raceSignal } from 'race-signal';
import {
	CredentialInputSchema,
	CredentialSchema,
	CredentialsRevisionSchema,
	CredentialsSnapshotSchema,
	type Credential,
	type CredentialInput,
	type CredentialPatch,
} from '../shared/credentials-types.js';

import { credentialLabels } from './credential-labels.js';
import { inlineCredentialInput } from './inline-credential.js';
import { usePrivateKeyUpload } from './use-private-key-upload.js';
import { useCredentialPicker } from './use-credential-picker.js';
import type {
	Credential as CredentialSummary,
	CredentialCreateOptions,
	CredentialPickerProps,
	CredentialPickerEvents,
	CredentialsClientApi,
} from './credentials-client-contract.js';

function itemPath(id: string, expectedUpdatedAt?: number) {
	const path = '/credentials/' + encodeURIComponent(id);
	return expectedUpdatedAt === undefined
		? path
		: path + '?expectedUpdatedAt=' + encodeURIComponent(expectedUpdatedAt);
}

function summarize({ id, name, type, username }: CredentialSummary): CredentialSummary {
	return Object.freeze({ id, name, type, username });
}

export class CredentialsClient {
	readonly #items = shallowRef<readonly Credential[]>([]);
	readonly #loaded = ref(false);
	readonly #requests = ref(0);
	readonly items = readonly(this.#items);
	readonly loaded = readonly(this.#loaded);
	readonly pending = readonly(this.#requests);
	#revision: number | undefined;
	#snapshotRevision: number | undefined;
	#generation = 0;
	#subscribed = false;
	#reading: Promise<void> | undefined;

	readonly #context: PluginContextApi;

	constructor(context: PluginContextApi) {
		this.#context = context;
	}

	readonly picker = markRaw(
		defineComponent<CredentialPickerProps, CredentialPickerEvents>(
			(props, { emit }) => {
				const picker = useCredentialPicker(props, this.items, this.#context.signal, (item) =>
					emit('finish', item && summarize(item)),
				);
				const dialog = shallowRef<(typeof import('./CredentialPicker.vue'))['default']>();
				const { signal } = picker;
				if (!signal.aborted) {
					const loading = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
					void raceSignal(import('./CredentialPicker.vue'), loading)
						.then((module) => {
							if (!signal.aborted) dialog.value = module.default;
						})
						.catch((cause) => {
							this.report(cause, signal);
							picker.finish();
						});
				}
				return () =>
					dialog.value && picker.open.value ? h(dialog.value, { ...props, runtime: this, picker }) : null;
			},
			{
				name: 'CredentialPicker',
				inheritAttrs: false,
				props: {
					view: { type: Object as PropType<PluginViewApi>, required: true },
					signal: { type: Object as PropType<AbortSignal>, required: true },
					types: { type: Array as PropType<CredentialPickerProps['types']>, required: true },
					currentId: String,
					createOnly: Boolean,
				},
				emits: ['finish'],
			},
		),
	);

	readonly service: CredentialsClientApi = {
		credentialLabels,
		inlineCredentialInput,
		usePrivateKeyUpload,
		items: computed(() => Object.freeze(this.#items.value.map(summarize))),
		loaded: this.loaded,
		refresh: this.refresh.bind(this),
		picker: this.picker,
		create: this.create.bind(this),
	};

	async reload(signal: AbortSignal): Promise<void> {
		if (signal.aborted) return;

		const run = () => (signal.aborted ? undefined : this.refresh(signal));

		try {
			await run();
		} catch {
			if (!signal.aborted)
				this.#context.app.log.report({
					level: 'error',
					code: 'CREDENTIALS_CATALOG_UNAVAILABLE',
					userVisible: true,
					retry: { signal, run },
				});
		}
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
				// A revision may arrive after the read resolves but before its promise is cleared.
				if (this.#revision !== undefined && (this.#snapshotRevision ?? -1) < this.#revision)
					return this.refresh();
			}));
		return raceSignal(reading, signal);
	}

	async #read(): Promise<void> {
		const signal = AbortSignal.any([this.#context.signal, AbortSignal.timeout(5000)]);
		signal.throwIfAborted();
		if (!this.#subscribed) {
			this.#context.app.state.subscribe('credentials', CredentialsRevisionSchema, {
				updated: ({ revision }) => {
					this.#revision = revision;
					if (this.#reading || (this.#snapshotRevision ?? -1) >= revision) return;
					if (this.#loaded.value) {
						void this.reload(this.#context.signal);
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
				const data = await this.#context.app.http.json('/credentials', CredentialsSnapshotSchema, { signal });
				signal.throwIfAborted();
				if (generation !== this.#generation || (this.#revision !== undefined && data.revision < this.#revision))
					continue;
				this.#snapshotRevision = data.revision;
				this.#items.value = data.items;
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
				: cause instanceof Error && /^CREDENTIALS_[A-Z_]+$/u.test(cause.message)
					? cause.message
					: 'CREDENTIALS_OPERATION_FAILED';
		this.#context.app.log.report({ level: 'error', code, userVisible });
		if (
			code === 'CREDENTIALS_ITEM_CHANGED' ||
			code === 'CREDENTIALS_CREATE_CHANGED' ||
			code === 'CREDENTIALS_NOT_FOUND'
		) {
			// Refresh the catalog, never the stale draft or its precondition.
			this.#generation++;
			void this.reload(this.#context.signal);
		}
	}

	create(input: CredentialInput, options?: CredentialCreateOptions) {
		const parsed = CredentialInputSchema.safeParse(input);
		if (!parsed.success)
			return Promise.reject(
				Object.assign(new Error('CREDENTIALS_INVALID_REQUEST'), { code: 'CREDENTIALS_INVALID_REQUEST' }),
			);
		return this.save(parsed.data, undefined, options?.view, {
			signal: options?.signal,
			silent: options?.silent,
		}).then(summarize);
	}

	async #submitCreation(value: CredentialInput | CredentialPatch, creation: CredentialCreation, signal: AbortSignal) {
		if (this.#snapshotRevision === undefined && !creation.attempted) await this.refresh(signal);
		signal.throwIfAborted();
		const { receipt, retry } = creation.submit(this.#snapshotRevision);

		const send = (body: unknown) => {
			signal.throwIfAborted();
			const parsed = CredentialCreateRequestSchema.safeParse(body);
			if (!parsed.success) throw new Error('CREDENTIALS_INVALID_REQUEST');
			return this.#context.app.http.json('/credentials', CredentialSchema, {
				method: 'POST',
				signal,
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(parsed.data),
			});
		};

		try {
			if (retry) {
				// Only a definitive absence from this vault permits a second write.
				// A timeout, unknown 404 or edited/retired receipt is not that proof.
				try {
					return await send(receipt);
				} catch (cause) {
					if (!(
						cause instanceof PluginHttpError &&
						cause.status === 404 &&
						cause.code === 'CREDENTIALS_CREATE_UNSEEN'
					))
						throw cause;
				}
			}
			return await send({ ...receipt, credential: value });
		} catch (cause) {
			if (cause instanceof PluginHttpError && cause.status < 500) throw cause;
			throw new Error('CREDENTIALS_CREATE_UNCONFIRMED');
		}
	}

	save(
		value: CredentialInput | CredentialPatch,
		id: string | undefined,
		view?: PluginViewApi,
		options?: { signal?: AbortSignal; silent?: boolean; creation?: CredentialCreation; expectedUpdatedAt?: number },
	) {
		return this.#context.app.tasks.run(
			async (signal) => {
				const items = this.#items.value;
				const generation = this.#generation;
				const url = id ? itemPath(id, options?.expectedUpdatedAt) : '/credentials';
				const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
				const item =
					!id && options?.creation
						? await this.#submitCreation(value, options.creation, timeout)
						: await this.#context.app.http.json(url, CredentialSchema, {
								method: id ? 'PATCH' : 'POST',
								signal: timeout,
								headers: { 'content-type': 'application/json' },
								body: JSON.stringify(id ? { patch: value } : { credential: value }),
							});
				signal.throwIfAborted();
				if (!options?.silent)
					this.#context.app.log.report({ level: 'info', code: 'CREDENTIALS_SAVED', userVisible: true });
				const catalogChanged = items !== this.#items.value || generation !== this.#generation;
				this.#generation++;
				if (catalogChanged) {
					void this.reload(this.#context.signal);
				} else {
					// A no-op PATCH publishes no new revision, so replacing a row must not reorder it.
					const index = items.findIndex(({ id }) => id === item.id);
					const next = [...items];
					if (index < 0) next.push(item);
					else next[index] = item;
					this.#items.value = next;
				}
				return item;
			},
			{ view, signal: options?.signal },
		);
	}

	remove(id: string, view: PluginViewApi, expectedUpdatedAt?: number) {
		return this.#context.app.tasks.run(
			async (signal) => {
				await this.#context.app.http.json(itemPath(id, expectedUpdatedAt), z.undefined(), {
					method: 'DELETE',
					signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
				});
				signal.throwIfAborted();
				this.#context.app.log.report({ level: 'info', code: 'CREDENTIALS_DELETED', userVisible: true });
				this.#generation++;
				this.#items.value = this.#items.value.filter((item) => item.id !== id);
			},
			{ view },
		);
	}
}
