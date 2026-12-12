import { useWorkspaceTransfers } from './transfers/workspace-transfers';
import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import { PluginHttpError, type PluginContextApi } from 'nexus-terminal/browser';
import { FileEntrySchema, type FileEntry } from '../shared/workspace-file-types';
import { DirectoryCache } from './files/directory-cache';
import type { UploadTreeEntry } from './files/transfer-tree';
import { useWorkspaceFilesState } from './files/workspace-files-state';
import { WorkspaceClient } from './workspace-client';

const prefetchDelay = 20;

export function useFiles(
	ctx: PluginContextApi,
	sessionId: string,
	viewSignal: AbortSignal,
	path: Ref<string>,
	enabled: () => boolean,
	connected: () => boolean,
	readTerminalDirectory?: () => Promise<string> | undefined,
) {
	const shared = useWorkspaceFilesState();
	const lifetime = new AbortController();
	const signal = AbortSignal.any([viewSignal, ctx.signal, lifetime.signal]);
	const client = new WorkspaceClient(ctx, signal);
	const root = 'sessions/' + sessionId;
	const entries = shallowRef<FileEntry[]>([]),
		loaded = ref(false),
		loading = ref(false),
		loadingOrigin = ref<'navigation' | 'terminal' | 'background'>(),
		mutating = ref(false);
	let revision = 0,
		appliedRevision = -1;
	let intent = 0;
	const requestedPath = ref(path.value);
	const directoryRevision = computed(() => shared.directoryRevision(sessionId));
	const directoryChanging = computed(() => loading.value && (!loaded.value || requestedPath.value !== path.value));
	let prefetchTimer: ReturnType<typeof setTimeout> | undefined;
	let rejectedPrefetchTarget: string | undefined;
	let prefetchRevision = 0;
	let readNotice: AbortController | undefined;
	const transfers = useWorkspaceTransfers();
	const busy = computed(() => mutating.value);
	const showDirectoryLoading = computed(
		() => loading.value && (directoryChanging.value || loadingOrigin.value !== 'background'),
	);
	const showRefreshLoading = computed(
		() =>
			loading.value &&
			(loadingOrigin.value === 'navigation' || (loadingOrigin.value === 'background' && !loaded.value)),
	);

	const directoryCache = new DirectoryCache(
		(remote, requestSignal) => client.directory(sessionId, remote, requestSignal),
		signal,
	);

	function cancelScheduledPrefetch(): void {
		clearTimeout(prefetchTimer);
		prefetchTimer = undefined;
	}

	function cancelPrefetch(keep?: string): void {
		cancelScheduledPrefetch();
		prefetchRevision++;
		if (!loading.value) directoryCache.cancelExcept(keep);
	}

	function prefetch(remote: string): void {
		cancelScheduledPrefetch();
		if (
			signal.aborted ||
			!enabled() ||
			loading.value ||
			remote === path.value ||
			remote === rejectedPrefetchTarget ||
			directoryCache.get(remote)
		)
			return;
		prefetchTimer = setTimeout(() => {
			prefetchTimer = undefined;
			if (signal.aborted || !enabled() || loading.value) return;
			const current = ++prefetchRevision;
			void directoryCache.read(remote).catch(() => {
				if (!signal.aborted && current === prefetchRevision) rejectedPrefetchTarget = remote;
			});
		}, prefetchDelay);
	}

	function invalidate(): void {
		clearReadNotice();
		cancelPrefetch();
		rejectedPrefetchTarget = undefined;
		directoryCache.invalidate();
		revision++;
		intent++;
		appliedRevision = -1;
		loading.value = false;
		loadingOrigin.value = undefined;
	}

	function clearReadNotice(): void {
		readNotice?.abort();
		readNotice = undefined;
	}

	async function navigate(
		remote: string,
		origin: 'navigation' | 'terminal' | 'background' = 'navigation',
		recover = false,
	) {
		clearReadNotice();
		cancelPrefetch(remote);
		const current = ++revision;
		if (origin !== 'background') intent++;
		requestedPath.value = remote;
		const cached = directoryCache.get(remote);
		loadingOrigin.value = origin;
		loading.value = !cached;
		let refreshAfterRead = false;
		try {
			let candidate = remote;
			for (;;) {
				const readingRevision = directoryRevision.value;
				try {
					const value = await directoryCache.read(candidate);
					if (current !== revision || signal.aborted) return;
					refreshAfterRead = readingRevision !== directoryRevision.value;
					if (refreshAfterRead) directoryCache.clear();
					requestedPath.value = value.path;
					path.value = value.path;
					entries.value = value.entries;
					loaded.value = true;
					appliedRevision = readingRevision;
					return value.path;
				} catch (cause) {
					if (current !== revision || signal.aborted) return;
					if (readingRevision !== directoryRevision.value) continue;
					if (
						!recover ||
						!candidate.startsWith('/') ||
						candidate === '/' ||
						!(cause instanceof PluginHttpError) ||
						![404, 403].includes(cause.status)
					)
						throw cause;
					candidate = candidate.replace(/\/[^/]+\/?$/, '') || '/';
				}
			}
		} catch (cause) {
			if (current !== revision || signal.aborted) return;
			requestedPath.value = path.value;
			if (enabled() && connected()) {
				const notice = new AbortController();
				readNotice = notice;
				const retrySignal = AbortSignal.any([signal, notice.signal]);
				client.report(cause, {
					signal: retrySignal,

					async run() {
						if (!retrySignal.aborted && enabled() && connected()) await navigate(remote, origin, recover);
					},
				});
			} else if (origin !== 'background') client.report(cause);
		} finally {
			if (current === revision) {
				loading.value = false;
				loadingOrigin.value = undefined;
				if (refreshAfterRead && enabled() && connected() && !signal.aborted)
					void navigate(requestedPath.value, 'background', true);
			}
		}
	}

	async function load(remote?: string) {
		if (!enabled() || signal.aborted) return;
		if (remote === undefined) invalidate();
		return navigate(remote ?? requestedPath.value, 'navigation', remote === undefined && loaded.value);
	}

	/** CWD lookup must not supersede a newer directory navigation. */
	async function followTerminal() {
		if (!enabled() || !connected() || signal.aborted) return;
		const current = ++intent;
		try {
			const remote = await readTerminalDirectory?.();
			if (!remote) return;
			if (current !== intent || !enabled() || !connected() || signal.aborted) return;
			return navigate(remote, 'terminal');
		} catch (cause) {
			if (current === intent && !signal.aborted) client.report(cause);
		}
	}

	function upload(files: FileList | File[]) {
		transfers?.upload(
			sessionId,
			path.value,
			files,
			false,
			shared.sessions.value.find((item) => item.id === sessionId)?.name,
		);
	}

	function download(entry: FileEntry) {
		return transfers?.download(sessionId, entry.path, signal);
	}

	function uploadTree(entries: readonly UploadTreeEntry[], directory: string) {
		return transfers?.uploadTree(
			sessionId,
			directory,
			entries,
			shared.sessions.value.find((item) => item.id === sessionId)?.name,
		);
	}

	async function downloadSelection(entries: readonly FileEntry[]) {
		if (!entries.length) return;
		try {
			if (entries.length === 1 && entries[0].kind !== 'directory') {
				const entry = entries[0];
				if (entry.kind === 'link') {
					const resolved = await client.request(
						root + '/files/resolve?' + new URLSearchParams({ path: entry.path }),
						'GET',
						undefined,
						FileEntrySchema,
					);
					if (resolved.kind === 'directory') {
						await transfers?.downloadArchive(sessionId, [resolved.path], signal);
						return;
					}
				}
				await download(entry);
			} else {
				await transfers?.downloadArchive(
					sessionId,
					entries.map((entry) => entry.path),
					signal,
				);
			}
		} catch (cause) {
			client.report(cause);
		}
	}

	watch(
		[enabled, connected, directoryRevision],
		([active, online, current], [, wasOnline, previous]) => {
			if (wasOnline && !online) invalidate();
			else if (previous !== undefined && current !== previous) {
				cancelPrefetch();
				rejectedPrefetchTarget = undefined;
				if (loadingOrigin.value === undefined) directoryCache.invalidate();
				else directoryCache.clear();
			}
			if (!active) {
				clearReadNotice();
				cancelPrefetch();
			}
			// The first directory read opens the SFTP channel, even while the panel is hidden.
			if (
				online &&
				(active || !wasOnline) &&
				!signal.aborted &&
				appliedRevision !== current &&
				loadingOrigin.value === undefined
			)
				void navigate(requestedPath.value, 'background', true);
		},
		{ immediate: true, flush: 'sync' },
	);
	onScopeDispose(() => {
		lifetime.abort();
		invalidate();
	});
	return {
		path,
		entries,
		loaded,
		loading,
		directoryChanging,
		showDirectoryLoading,
		showRefreshLoading,
		mutating,
		busy,
		load,
		followTerminal,
		prefetch,
		cancelScheduledPrefetch,
		upload,
		uploadTree,
		download,
		downloadSelection,
	};
}
