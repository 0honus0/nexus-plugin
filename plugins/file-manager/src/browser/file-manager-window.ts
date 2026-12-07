import {
	computed,
	defineAsyncComponent,
	defineComponent,
	h,
	markRaw,
	onScopeDispose,
	provide,
	ref,
	shallowReactive,
	type PropType,
	type Ref,
} from 'vue';
import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
import type { ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
import type { HostConfirmation } from '../../../../shared/browser/connections/connection-view-types.js';
import { useI18n } from 'vue-i18n';
import { z } from 'zod';
import { FileManagerI18n } from './file-manager-i18n.js';
import {
	FileSessionListSchema,
	OpenFileSessionResultSchema,
	type FileHostTrust,
	type FileSessionInfo,
} from '../shared/file-session-types.js';
import type { FileManagerOpenFile } from './file-document-types.js';
import type { FileEntry } from '../shared/workspace-file-types.js';
import type { FileManagerWindowApi, FileTerminalDirectoryApi } from './file-manager-api.js';
import { WorkspaceClient } from './workspace-client.js';
import { WorkspaceFilesState, workspaceFilesStateKey } from './files/workspace-files-state.js';
import { WorkspacePreviewFile } from './files/workspace-preview-file.js';
import { WorkspaceTransfers, workspaceTransfersKey } from './transfers/workspace-transfers.js';
import { filePreferencesKey, type FilePreferences } from './file-preferences.js';
import { acceptWorkspaceHost } from './workspace-host-trust.js';

const FileManagerPanel = defineAsyncComponent(() => import('./FileManagerPanel.vue'));

const TransferCenter = defineAsyncComponent(() => import('./transfers/TransferCenter.vue'));

interface FileWindowSession {
	readonly controller: AbortController;
	readonly signal: AbortSignal;
	readonly connectionId: string;
	readonly purpose: 'tab' | 'destination';
	readonly directory: Ref<string>;
	panelBusy: boolean;
	state: 'opening' | 'confirm-host' | 'connected' | 'disconnected';
	trust: FileHostTrust;
	host?: HostConfirmation;
	connectionHost?: string;
	session?: FileSessionInfo;
	socket?: ReturnType<PluginContextApi['app']['ws']['connect']>;
	opening?: Promise<void>;
}

export class FileManagerWindow implements FileManagerWindowApi {
	readonly #lifetime = new AbortController();
	readonly #entries = shallowReactive(new Map<string, FileWindowSession>());
	readonly #signal: AbortSignal;
	readonly #client: WorkspaceClient;
	readonly #transfers: WorkspaceTransfers;
	readonly #files: WorkspaceFilesState;
	#disposal?: Promise<void>;
	#resumeRead?: AbortController;
	readonly panel;
	readonly transferCenter;
	readonly activeTransfers;
	readonly transfersOpen;
	readonly confirmDeletion;
	readonly preferencesLoaded;

	constructor(
		readonly context: PluginContextApi,
		view: PluginWindowApi,
		ownerSignal: AbortSignal,
		preferences: FilePreferences,
		private readonly openPreview: FileManagerOpenFile,
		private readonly connections: Readonly<Ref<ConnectionsClientApi | undefined>>,
	) {
		this.#signal = AbortSignal.any([context.signal, view.signal, ownerSignal, this.#lifetime.signal]);
		this.#signal.throwIfAborted();
		this.#client = new WorkspaceClient(context, this.#signal);
		this.#files = new WorkspaceFilesState(
			computed(() =>
				[...this.#entries.values()].flatMap((entry) =>
					entry.purpose === 'tab' && entry.session && entry.state === 'connected' ? [entry.session] : [],
				),
			),
			computed(() => connections.value?.catalog.value.connections ?? []),
		);
		this.#transfers = new WorkspaceTransfers(context, this.#signal, this.#files.changed);
		context.app.lifecycle.onResume(this.#resume, this.#signal);
		this.activeTransfers = computed(() => this.#transfers.active.value.length);
		this.transfersOpen = computed(() => this.#transfers.open.value);
		this.confirmDeletion = computed(() => preferences.confirmDeletion.value);
		this.preferencesLoaded = computed(() => preferences.loaded.value);
		this.setConfirmDeletion = (value: boolean) => preferences.setConfirmDeletion(value);
		if (!preferences.loaded.value) void preferences.refresh();
		const window = this;
		this.panel = markRaw(
			defineComponent({
				inheritAttrs: false,
				props: {
					ownerId: { type: String, required: true },
					active: Boolean,
					filesOnly: Boolean,
					scale: Number,
					terminalDirectory: Object as PropType<FileTerminalDirectoryApi>,
				},

				setup(props, { attrs }) {
					const { locale } = useI18n({ useScope: 'global' });
					const i18n = new FileManagerI18n(locale);
					onScopeDispose(i18n.dispose);
					provide(filePreferencesKey, preferences);
					provide(workspaceFilesStateKey, window.#files);
					provide(workspaceTransfersKey, window.#transfers);
					return () => h(FileManagerPanel, { ...attrs, ...props, window, i18n });
				},
			}),
		);
		this.transferCenter = markRaw(
			defineComponent({
				props: { narrow: Boolean },

				setup(props) {
					const { locale } = useI18n({ useScope: 'global' });
					const i18n = new FileManagerI18n(locale);
					onScopeDispose(i18n.dispose);
					return () => h(TransferCenter, { transfers: window.#transfers, i18n, narrow: props.narrow });
				},
			}),
		);
	}

	readonly setConfirmDeletion: (value: boolean) => Promise<void>;

	readonly toggleTransfers = () => (this.#transfers.open.value = !this.#transfers.open.value);

	readonly hideTransfers = () => (this.#transfers.open.value = false);

	readonly hasPendingOperations = (ownerId?: string): boolean => {
		if (this.#signal.aborted) return false;
		const sessions = ownerId === undefined ? [...this.#entries.values()] : [this.#entries.get(ownerId)];
		return sessions.some(
			(entry) => entry?.session && (entry.panelBusy || this.#transfers.hasPending(entry.session.id)),
		);
	};

	setPanelBusy(ownerId: string, sessionId: string, busy: boolean): void {
		const entry = this.#entries.get(ownerId);
		if (entry?.session?.id === sessionId) entry.panelBusy = busy;
	}

	get(id: string): FileWindowSession | undefined {
		return this.#entries.get(id);
	}

	openSession(id: string, connectionId: string, purpose: FileWindowSession['purpose'] = 'tab'): void {
		if (this.#signal.aborted || this.#entries.has(id)) return;
		this.#open(id, this.#registerSession(id, connectionId, purpose));
	}

	#registerSession(
		id: string,
		connectionId: string,
		purpose: FileWindowSession['purpose'],
		directory = ref('.'),
	): FileWindowSession {
		const controller = new AbortController();
		const entry = shallowReactive<FileWindowSession>({
			controller,
			signal: AbortSignal.any([this.#signal, controller.signal]),
			connectionId,
			purpose,
			directory,
			panelBusy: false,
			state: 'opening',
			trust: {},
		});
		this.#entries.set(id, entry);
		return entry;
	}

	confirm(id: string): void {
		const entry = this.#entries.get(id);
		if (!entry?.host || entry.opening) return;
		entry.trust = acceptWorkspaceHost(entry.trust, entry.host);
		this.#open(id, entry);
	}

	cancel(id: string): void {
		const entry = this.#entries.get(id);
		if (!entry) return;
		entry.host = undefined;
		entry.trust = {};
		entry.state = 'disconnected';
	}

	async retry(id: string): Promise<void> {
		const previous = this.#entries.get(id);
		if (previous?.state !== 'disconnected' || this.#signal.aborted) return;
		// Publish the replacement before waiting so the tab can still cancel its owner.
		const entry = this.#registerSession(id, previous.connectionId, previous.purpose, previous.directory);
		await this.#closeEntry(previous);
		if (this.#entries.get(id) === entry) this.#open(id, entry);
	}

	readonly #resume = async (): Promise<void> => {
		if (this.#signal.aborted) return;
		this.#resumeRead?.abort();
		this.#resumeRead = undefined;
		const candidates = [...this.#entries].flatMap(([id, entry]) =>
			entry.purpose === 'tab' && entry.session && (entry.state === 'connected' || entry.state === 'disconnected')
				? [{ id, entry, session: entry.session }]
				: [],
		);
		if (!candidates.length) return;
		const read = new AbortController();
		this.#resumeRead = read;
		const signal = AbortSignal.any([this.#signal, read.signal]);
		const client = new WorkspaceClient(this.context, signal);
		try {
			const { items } = await client.request('sessions', 'GET', undefined, FileSessionListSchema);
			const { foreground, online } = this.context.app.lifecycle.state.value;
			if (signal.aborted || !foreground || !online) return;
			const live = new Set(items.map(({ id }) => id));
			let refresh = false;
			const reopening: Promise<void>[] = [];
			for (const { id, entry, session } of candidates) {
				if (this.#entries.get(id) !== entry || entry.session !== session || entry.signal.aborted) continue;
				if (!live.has(session.id)) {
					entry.state = 'disconnected';
					reopening.push(this.retry(id));
				} else if (entry.state === 'disconnected') this.#attach(id, entry, session);
				else if (entry.state === 'connected') refresh = true;
			}
			if (refresh) this.#files.changed();
			await Promise.all(reopening);
		} catch (cause) {
			if (!signal.aborted) throw cause;
		} finally {
			if (this.#resumeRead === read) this.#resumeRead = undefined;
		}
	};

	openFile(ownerId: string, sessionId: string, file: FileEntry, mode: 'reuse' | 'new'): boolean {
		const entry = this.#entries.get(ownerId);
		if (this.#signal.aborted || entry?.state !== 'connected' || entry.session?.id !== sessionId) return false;
		return this.openPreview(
			new WorkspacePreviewFile(
				this.#client,
				entry.signal,
				this.#transfers,
				sessionId,
				entry.connectionHost ?? entry.session.name,
				file,
				mode,
			),
		);
	}

	#open(id: string, entry: FileWindowSession): void {
		if (entry.opening || this.#signal.aborted) return;
		entry.state = 'opening';
		const { signal } = entry;

		const request = Promise.resolve().then(async () => {
			signal.throwIfAborted();
			const connection = this.connections.value?.catalog.value.connections.find(
				({ id }) => id === entry.connectionId,
			);
			const address = connection && { host: connection.host, port: connection.port };
			const client = new WorkspaceClient(this.context, signal);
			const { result } = await client.request(
				'sessions',
				'POST',
				{ ...entry.trust, connectionId: entry.connectionId },
				OpenFileSessionResultSchema,
			);
			if (signal.aborted || this.#entries.get(id) !== entry) {
				if (result.state === 'opened') await this.#release(result.session.id);
				return;
			}
			if (result.state === 'confirm-host') {
				entry.host = address ? { ...result, address } : result;
				entry.state = 'confirm-host';
				return;
			}
			entry.host = undefined;
			entry.connectionHost = address?.host;
			entry.session = result.session;
			this.#attach(id, entry, result.session);
		});
		entry.opening = request
			.catch((cause) => {
				if (signal.aborted) return;
				const session = entry.session;
				entry.session = undefined;
				entry.state = 'disconnected';
				entry.host = undefined;
				this.#client.report(cause);
				if (session) return this.#release(session.id);
			})
			.finally(() => (entry.opening = undefined));
	}

	#attach(id: string, entry: FileWindowSession, session: FileSessionInfo): void {
		entry.socket?.close(4000);
		entry.socket = undefined;
		const socket = this.context.app.ws.connect('/file-session?sessionId=' + encodeURIComponent(session.id), {
			signal: entry.signal,

			onConnected: () => {
				if (current()) entry.state = 'connected';
			},

			onDisconnected: () => {
				if (current()) entry.state = 'disconnected';
			},
		});
		entry.socket = socket;
		entry.state = 'opening';

		const current = () => !entry.signal.aborted && this.#entries.get(id) === entry && entry.socket === socket;
	}

	async #release(session: string): Promise<void> {
		if (this.context.signal.aborted) return;
		const client = new WorkspaceClient(this.context, this.context.signal);
		try {
			await client.request('sessions/' + session, 'DELETE', undefined, z.undefined());
		} catch (cause) {
			this.#client.report(cause);
		}
	}

	readonly closeSession = async (ownerId: string): Promise<void> => {
		const entry = this.#entries.get(ownerId);
		if (!entry) return;
		this.#entries.delete(ownerId);
		await this.#closeEntry(entry);
	};

	async #closeEntry(entry: FileWindowSession): Promise<void> {
		entry.controller.abort();
		entry.socket?.close();
		if (entry.session) {
			this.#transfers.abortUploads(entry.session.id);
			this.#files.dropClipboard(entry.session.id);
			await this.#release(entry.session.id);
		}
		await entry.opening;
	}

	readonly dispose = (): Promise<void> => (this.#disposal ??= this.#dispose());

	async #dispose(): Promise<void> {
		this.#lifetime.abort();
		this.#transfers.dispose();
		this.#files.dispose();
		await Promise.allSettled([...this.#entries.keys()].map(this.closeSession));
	}
}
