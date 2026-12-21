import {
	computed,
	defineAsyncComponent,
	defineComponent,
	h,
	markRaw,
	provide,
	ref,
	shallowReactive,
	watch,
	type PropType,
	type ShallowRef,
	type Ref,
} from 'vue';
import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
import { raceSignal } from 'race-signal';

import { z } from 'zod';
import { useFileManagerI18n } from './file-manager-i18n.js';
import {
	FileAttachmentSchema,
	OpenFileSessionResultSchema,
	type FileSessionInfo,
} from '../shared/file-session-types.js';
import { PreviewSession } from './preview-document.js';
import type { FileManagerOpenFile } from './file-document-types.js';
import type { FileEntry } from '../shared/workspace-file-types.js';
import type {
	FileManagerPanelEvents,
	ToolbarLayout,
	FileManagerPanelProps,
	FileManagerWindowApi,
	FileTerminalDirectoryApi,
	FileTransferCenterProps,
	TerminalFileTarget,
} from './file-manager-api.js';
import { FileClient } from './file-client.js';
import { WorkspaceFilesState, workspaceFilesStateKey } from './files/workspace-files-state.js';
import { WorkspacePreviewFile } from './files/workspace-preview-file.js';
import { WorkspaceTransfers, workspaceTransfersKey } from './transfers/workspace-transfers.js';
import { filePreferencesKey, type FilePreferences } from './file-preferences.js';
import type { HostConfirmation, HostTrust } from '@nexus-terminal/connections/ssh-host-trust';
import { fileManagerServicesKey, type FileManagerServices } from './file-manager-services.js';
import type { FileManagerResume } from './file-manager-resume.js';

const FileManagerPanel = defineAsyncComponent(() => import('./FileManagerPanel.vue'));

const TransferCenter = defineAsyncComponent(() => import('./transfers/TransferCenter.vue'));

export type HostIdentity = HostConfirmation & { address?: Pick<Connection, 'host' | 'port'> };

interface FileWindowSession {
	readonly controller: AbortController;
	readonly signal: AbortSignal;
	readonly connectionId: string;
	pinned?: TerminalFileTarget;
	readonly expectedUpdatedAt?: number;
	readonly purpose: 'tab' | 'destination';
	readonly directory: Ref<string>;
	readonly previews: PreviewSession;
	panelBusy: boolean;
	state: 'opening' | 'confirm-host' | 'connected' | 'disconnected';
	trust: HostTrust;
	host?: HostIdentity;
	connectionHost?: string;
	session?: FileSessionInfo;
	attachmentId?: string;
	attachmentRejected?: boolean;
	socket?: ReturnType<PluginContextApi['app']['ws']['connect']>;
	opening?: Promise<void>;
	releasing?: Promise<void>;
}

export class FileManagerWindow implements FileManagerWindowApi {
	readonly #lifetime = new AbortController();
	readonly #entries = shallowReactive(new Map<string, FileWindowSession>());
	readonly #signal: AbortSignal;
	readonly #client: FileClient;
	readonly #transfers: WorkspaceTransfers;
	readonly #files: WorkspaceFilesState;
	#disposal?: Promise<void>;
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
		resume: FileManagerResume,
		services: Readonly<ShallowRef<FileManagerServices | undefined>>,
	) {
		this.#signal = AbortSignal.any([context.signal, view.signal, ownerSignal, this.#lifetime.signal]);
		this.#signal.throwIfAborted();
		this.#client = new FileClient(context, this.#signal);
		this.#files = new WorkspaceFilesState(
			computed(() =>
				[...this.#entries.values()].flatMap((entry) =>
					entry.purpose === 'tab' && entry.session && entry.state === 'connected' ? [entry.session] : [],
				),
			),
			computed(() => connections.value?.catalog.value.connections ?? []),
		);
		const stopConfirmations = watch(this.#files.connections, () => {
			for (const [id, entry] of this.#entries) {
				if (entry.state === 'confirm-host' && !entry.pinned && !this.#currentProfile(entry)) this.cancel(id);
			}
		});
		this.#signal.addEventListener('abort', stopConfirmations, { once: true });
		this.#transfers = new WorkspaceTransfers(context, this.#signal, this.#files);
		resume.track(this, this.#signal);
		const removeGuard = view.onBeforeClose((event) => {
			const attempt = new AbortController();
			if (!this.#prepareClose(this.#entries.values(), attempt.signal)) {
				event.preventDefault();
				return;
			}

			// The host shares the pending result with subsequent callers. A
			// later close hook may still veto the request or fail.
			const resumeEditing = () => attempt.abort();

			void view.requestClose().then(resumeEditing, resumeEditing);
		});
		this.#signal.addEventListener('abort', removeGuard, { once: true });
		this.activeTransfers = computed(() => this.#transfers.active.value.length);
		this.transfersOpen = computed(() => this.#transfers.open.value);
		this.confirmDeletion = computed(() => preferences.confirmDeletion.value);
		this.preferencesLoaded = computed(() => preferences.deletionLoaded.value);
		this.setConfirmDeletion = (value: boolean) => preferences.setConfirmDeletion(value);
		if (!preferences.deletionLoaded.value) void preferences.refreshDeletion();
		if (!preferences.favoritesLoaded.value) void preferences.refreshFavorites();
		const window = this;
		this.panel = markRaw(
			defineComponent<FileManagerPanelProps, FileManagerPanelEvents>(
				(props, { emit }) => {
					const i18n = useFileManagerI18n();
					provide(fileManagerServicesKey, services);

					provide(filePreferencesKey, preferences);
					provide(workspaceFilesStateKey, window.#files);
					provide(workspaceTransfersKey, window.#transfers);
					return () =>
						services.value
							? h(FileManagerPanel, {
									...props,
									window,
									i18n,

									onScale: (value: number) => emit('scale', value),

									'onUpdate:toolbar': (value: ToolbarLayout) => emit('update:toolbar', value),
								})
							: null;
				},
				{
					inheritAttrs: false,
					props: {
						ownerId: { type: String, required: true },
						active: { type: Boolean, required: true },
						filesOnly: Boolean,
						toolbar: Object as PropType<ToolbarLayout>,
						editing: Boolean,
						sheet: Boolean,
						scale: Number,
						terminalDirectory: Object as PropType<FileTerminalDirectoryApi>,
					},
					emits: ['scale', 'update:toolbar'],
				},
			),
		);
		this.transferCenter = markRaw(
			defineComponent<FileTransferCenterProps>(
				(props) => {
					const i18n = useFileManagerI18n();
					provide(fileManagerServicesKey, services);

					return () =>
						services.value
							? h(TransferCenter, { transfers: window.#transfers, i18n, narrow: props.narrow })
							: null;
				},
				{
					inheritAttrs: false,
					props: { narrow: { type: Boolean, required: true } },
				},
			),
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

	prepareClose(ownerId: string, attempt: AbortSignal): boolean {
		const entry = this.#entries.get(ownerId);
		return this.#prepareClose(entry ? [entry] : [], attempt);
	}

	#prepareClose(entries: Iterable<FileWindowSession>, attempt: AbortSignal): boolean {
		if (attempt.aborted || this.#signal.aborted) return false;
		const sources = [...entries].map((entry) => entry.previews);
		if (!sources.every((source) => source.canClose())) return false;
		for (const source of sources) source.pause(attempt);
		return true;
	}

	setPanelBusy(ownerId: string, sessionId: string, busy: boolean): void {
		const entry = this.#entries.get(ownerId);
		if (entry?.session?.id === sessionId) entry.panelBusy = busy;
	}

	get(id: string): FileWindowSession | undefined {
		return this.#entries.get(id);
	}

	openSession(id: string, { connectionId, endpoint }: TerminalFileTarget): string | undefined {
		if (this.#signal.aborted) return;
		if (!this.#entries.has(id)) {
			this.#open(id, this.#registerSession(id, connectionId, 'tab', { connectionId, endpoint: { ...endpoint } }));
		}
		return this.#entries.get(id)?.pinned?.endpoint.binding;
	}

	openFileSession(id: string, connectionId: string, purpose: FileWindowSession['purpose'] = 'tab'): void {
		if (this.#signal.aborted || this.#entries.has(id)) return;
		this.#open(id, this.#registerSession(id, connectionId, purpose));
	}

	#registerSession(
		id: string,
		connectionId: string,
		purpose: FileWindowSession['purpose'],
		pinned?: TerminalFileTarget,
		directory = ref('.'),
	): FileWindowSession {
		const controller = new AbortController();
		const signal = AbortSignal.any([this.#signal, controller.signal]);
		const entry = shallowReactive<FileWindowSession>({
			controller,
			signal,
			previews: new PreviewSession(signal),
			connectionId,
			pinned,
			expectedUpdatedAt: pinned ? undefined : this.#profile(connectionId)?.updatedAt,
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
		if (!entry?.host || entry.opening || !this.connections.value) return;
		entry.trust = this.connections.value.acceptHost(entry.trust, entry.host);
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
		const entry = this.#entries.get(id);
		if (entry?.state !== 'disconnected' || entry.signal.aborted || entry.previews.readOnly) return;
		const { session, signal } = entry;
		if (session) {
			// A lost socket can still own a live session and unsaved previews.
			entry.state = 'opening';
			try {
				const live = await new FileClient(this.context, signal).liveSessions();
				if (signal.aborted || this.#entries.get(id) !== entry) return;
				entry.state = 'disconnected';
				if (entry.previews.readOnly) return;
				if (live.has(session.id)) return this.#attach(id, entry, session);
			} catch (cause) {
				if (!signal.aborted) {
					entry.state = 'disconnected';
					this.#client.report(cause);
				}
				return;
			}
		}
		await this.#replace(id, entry);
	}

	async #replace(id: string, previous: FileWindowSession, round?: AbortSignal): Promise<void> {
		if (!previous.previews.canClose()) return;
		// Publish the replacement before waiting so the tab can still cancel its owner.
		const entry = this.#registerSession(
			id,
			previous.connectionId,
			previous.purpose,
			previous.pinned,
			previous.directory,
		);
		entry.releasing = this.#closeEntry(previous);
		await this.#reopen(id, entry, round);
	}

	async #reopen(id: string, entry: FileWindowSession, round?: AbortSignal): Promise<void> {
		await entry.releasing;
		if (!entry.releasing || entry.signal.aborted || this.#entries.get(id) !== entry) return;
		const { foreground, online } = this.context.app.lifecycle.state.value;
		if (entry.previews.readOnly || (round && (round.aborted || !foreground || !online))) {
			// Leave the released tab available to the next resume or a manual retry.
			entry.state = 'disconnected';
			return;
		}
		entry.releasing = undefined;
		this.#open(id, entry);
	}

	async resume(readSessions: () => Promise<ReadonlySet<string>>, round: AbortSignal): Promise<void> {
		const signal = AbortSignal.any([this.#signal, round]);
		if (signal.aborted) return;
		const candidates = [...this.#entries].flatMap(([id, entry]) =>
			entry.purpose === 'tab' && entry.session && (entry.state === 'connected' || entry.state === 'disconnected')
				? [{ id, entry, session: entry.session, socket: entry.socket }]
				: [],
		);
		// A newer round may arrive while the previous one is still releasing a missing session.
		const reopening = [...this.#entries].flatMap(([id, entry]) =>
			entry.purpose === 'tab' && entry.releasing ? [this.#reopen(id, entry, signal)] : [],
		);
		try {
			if (!candidates.length) return;
			const live = await raceSignal(readSessions(), signal);
			const { foreground, online } = this.context.app.lifecycle.state.value;
			if (signal.aborted || !foreground || !online) return;
			let refresh = false;
			for (const { id, entry, session, socket } of candidates) {
				if (
					this.#entries.get(id) !== entry ||
					entry.session !== session ||
					entry.socket !== socket ||
					entry.state === 'opening' ||
					entry.previews.readOnly ||
					entry.signal.aborted
				)
					continue;
				if (!live.has(session.id)) {
					entry.state = 'disconnected';
					reopening.push(this.#replace(id, entry, signal));
				} else if (entry.state === 'disconnected') this.#attach(id, entry, session);
				else if (entry.state === 'connected') refresh = true;
			}
			if (refresh) this.#files.changed();
		} catch (cause) {
			if (!signal.aborted) throw cause;
		} finally {
			await Promise.all(reopening);
		}
	}

	openFile(ownerId: string, sessionId: string, file: FileEntry, mode: 'reuse' | 'new'): boolean {
		const entry = this.#entries.get(ownerId);
		if (
			this.#signal.aborted ||
			entry?.state !== 'connected' ||
			entry.session?.id !== sessionId ||
			entry.previews.readOnly
		)
			return false;
		return this.openPreview(
			new WorkspacePreviewFile(
				this.#client,
				entry.previews,
				this.#transfers,
				sessionId,
				entry.connectionHost ?? entry.session.name,
				file,
				mode,
			),
		);
	}

	#profile(connectionId: string) {
		return this.connections.value?.catalog.value.connections.find(({ id }) => id === connectionId);
	}

	#currentProfile(entry: FileWindowSession) {
		return (
			entry.expectedUpdatedAt !== undefined &&
			this.#profile(entry.connectionId)?.updatedAt === entry.expectedUpdatedAt
		);
	}

	#open(id: string, entry: FileWindowSession): void {
		if (entry.opening || this.#signal.aborted) return;
		entry.state = 'opening';
		const { signal } = entry;

		const request = Promise.resolve().then(async () => {
			signal.throwIfAborted();
			// Keep every confirmation on the revision selected for this attempt.
			if (!entry.pinned && !this.#currentProfile(entry)) return this.cancel(id);
			const connection = this.#profile(entry.connectionId);
			const address = entry.pinned?.endpoint ?? (connection && { host: connection.host, port: connection.port });
			const client = new FileClient(this.context, signal);
			const { result } = await client.request(
				entry.pinned ? 'terminal-sessions' : 'sessions',
				'POST',
				{
					...entry.trust,
					...(entry.pinned ?? {
						connectionId: entry.connectionId,
						expectedUpdatedAt: entry.expectedUpdatedAt,
					}),
				},
				OpenFileSessionResultSchema,
			);
			if (signal.aborted || this.#entries.get(id) !== entry) {
				if (result.state === 'opened') await this.#release(result.session.id);
				return;
			}
			if (result.state === 'confirm-host') {
				if (!entry.pinned && !this.#currentProfile(entry)) return this.cancel(id);
				entry.host = address ? { ...result, address } : result;
				entry.state = 'confirm-host';
				return;
			}
			entry.host = undefined;
			entry.connectionHost = address?.host;
			// A missing standalone session, like a terminal side panel, may
			// only redial the authenticated origin, never a later profile.
			entry.pinned ??= { connectionId: entry.connectionId, endpoint: result.origin };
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
		const query = new URLSearchParams({ sessionId: session.id });
		if (entry.attachmentId) query.set('replaces', entry.attachmentId);

		// The HTTP upgrade precedes the plugin's ownership check.
		const socket = this.context.app.ws.connect('/file-session?' + query, {
			signal: entry.signal,

			onMessage: (_socket, event) => {
				if (!current() || timeout === undefined) return;
				try {
					if (typeof event.data !== 'string') return fail();
					const { attachmentId } = FileAttachmentSchema.parse(JSON.parse(event.data));
					clear();
					entry.attachmentId = attachmentId;
					entry.attachmentRejected = false;
					entry.state = 'connected';
				} catch {
					fail();
				}
			},

			onDisconnected: (_socket, event) => {
				clear();
				if (!current()) return;
				// A rejected attachment may still belong to another panel.
				if (event?.code === 1008) entry.attachmentRejected = true;
				entry.state = 'disconnected';
			},
		});
		entry.socket = socket;
		entry.state = 'opening';

		const current = () => !entry.signal.aborted && this.#entries.get(id) === entry && entry.socket === socket;

		const fail = () => {
			clear();
			if (!current()) return;
			entry.state = 'disconnected';
			// A normal close releases only this socket's unconfirmed first session.
			// Reattached sessions can still have unsaved drafts.
			socket.close(entry.attachmentId ? 4000 : 1000);
		};

		let timeout: ReturnType<typeof setTimeout> | undefined = setTimeout(fail, 15_000);

		const clear = () => {
			clearTimeout(timeout);
			timeout = undefined;
			entry.signal.removeEventListener('abort', clear);
		};

		entry.signal.addEventListener('abort', clear, { once: true });
	}

	async #release(session: string): Promise<void> {
		if (this.context.signal.aborted) return;
		const client = new FileClient(this.context, this.context.signal);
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
			if (!entry.attachmentRejected) await this.#release(entry.session.id);
		}
		await entry.releasing;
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
