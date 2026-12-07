import { TransferTaskSchema, type SendMethod } from '../../shared/workspace-transfer-types';
import { z } from 'zod';
import { useWorkspaceTransfers } from '../transfers/workspace-transfers';
import { computed, reactive, onScopeDispose, ref, shallowRef, watch } from 'vue';
import type { FileManagerWindow } from '../file-manager-window.js';
import type { FileEntry } from '../../shared/workspace-file-types';
import { RemoteNameSchema, RemotePathSchema, DirectorySchema } from '../../shared/workspace-file-types';
import { workspaceFileBatchLimit } from '../../shared/workspace-file-operation-types';
import { WorkspaceClient } from '../workspace-client';
import { useWorkspaceFilesState } from './workspace-files-state';
import { workspaceUuid } from '../workspace-uuid';

export type FileOperation = 'mkdir' | 'file' | 'rename' | 'remove' | 'permissions' | 'compress' | 'extract' | 'send';

const batchOperations = new Set<FileOperation>(['remove', 'permissions', 'compress', 'send']);

/** Dialog state captures a selection. Menu changes never retarget an in-flight operation. */
export function useFileOperations(
	manager: Pick<FileManagerWindow, 'context' | 'get' | 'openSession' | 'closeSession' | 'retry' | 'confirm'>,
	sessionId: string,
	signal: AbortSignal,
	files: {
		path: { value: string };
		entries: { value: readonly FileEntry[] };
		mutating: { value: boolean };
		load(path?: string): Promise<unknown>;
	},
	confirmDeletion: () => boolean = () => true,
) {
	const lifetime = new AbortController();
	signal = AbortSignal.any([signal, lifetime.signal]);
	const { context: ctx } = manager;
	const destinationOwner = workspaceUuid();
	onScopeDispose(() => {
		lifetime.abort();
		void manager.closeSession(destinationOwner);
	});
	const shared = useWorkspaceFilesState(),
		client = new WorkspaceClient(ctx, signal);
	let browseRequest: AbortController | undefined;
	const transfers = useWorkspaceTransfers();
	const pendingCuts = new Map<string, string>();
	watch(
		() => transfers?.tasks.value,
		(items) => {
			for (const item of items ?? []) {
				const generation = pendingCuts.get(item.id);
				if (!generation) continue;
				if (item.state === 'completed') {
					shared.consumed(generation);
					pendingCuts.delete(item.id);
				} else if (['failed', 'canceled', 'unknown'].includes(item.state)) pendingCuts.delete(item.id);
			}
		},
	);
	const state = reactive({
		kind: undefined as FileOperation | undefined,
		entries: [] as FileEntry[],
		directory: '/',
		name: '',
		mode: '644',
		format: 'zip',
		password: '',
		encrypted: false,
		replaceExisting: false,
		destination: '/',
		targets: [] as string[],
		method: 'auto' as SendMethod,
		overwrite: false,
		browsing: false,
		directories: shallowRef<FileEntry[]>([]),
		reading: false,
	});
	const submittingMove = ref(false);
	let retry: (() => Promise<void>) | undefined;
	let sendBatchId = workspaceUuid();
	const sessions = computed(() => shared.sessions.value.filter((session) => session.id !== sessionId));
	const destinationConnection = computed(() => manager.get(destinationOwner));
	const destinationHost = computed(() => destinationConnection.value?.host);
	const connectingDestination = computed(() => destinationConnection.value?.state === 'opening');
	const destinationSession = computed(() => {
		if (state.targets.length !== 1) return;
		const [target] = state.targets;
		const connection = destinationConnection.value;
		if (connection?.connectionId === target && connection.state === 'connected') return connection.session;
		return sessions.value.find((item) => item.connectionId === target);
	});
	const servers = computed(() => {
		const source = shared.sessions.value.find((session) => session.id === sessionId)?.connectionId;
		return shared.connections.value.filter((connection) => connection.type === 'ssh' && connection.id !== source);
	});
	const valid = computed(() => {
		if (state.kind === 'remove') return state.entries.length > 0;
		if (state.kind === 'permissions') return /^[0-7]{3,4}$/.test(state.mode);
		if (state.kind === 'send')
			return (
				state.targets.length > 0 &&
				state.targets.length <= 128 &&
				RemotePathSchema.safeParse(state.destination).success &&
				state.targets.every((id) => servers.value.some((connection) => connection.id === id))
			);
		if (state.kind === 'extract') return state.destination.startsWith('/');
		return (
			RemoteNameSchema.safeParse(state.name).success &&
			(state.kind !== 'compress' || !state.encrypted || state.password.length > 0)
		);
	});

	// A directory response belongs to the exact dialog draft and destination session.
	// Reopening or editing the draft must not reuse a previous request's result.
	function invalidateBrowse() {
		browseRequest?.abort();
		browseRequest = undefined;
		state.reading = false;
		state.browsing = false;
		state.directories = [];
	}

	watch([() => state.targets, () => state.destination, () => destinationSession.value?.id], invalidateBrowse, {
		flush: 'sync',
	});
	watch(
		[() => state.kind, () => state.targets],
		([kind, targets]) => {
			const connection = destinationConnection.value;
			if (connection && (kind !== 'send' || targets.length !== 1 || targets[0] !== connection.connectionId))
				void manager.closeSession(destinationOwner);
		},
		{ flush: 'sync' },
	);
	watch([() => state.targets, () => state.destination, () => state.method], () => (sendBatchId = workspaceUuid()), {
		flush: 'sync',
	});

	async function perform(
		action: (overwrite: boolean) => Promise<void>,
		{ overwrite = false, allowOverwrite = true, refresh = true, refreshOnError = false } = {},
	) {
		if (files.mutating.value) return;
		files.mutating.value = true;
		invalidateBrowse();
		try {
			await action(overwrite);
			if (signal.aborted) return;
			if (refresh) shared.changed();
			state.kind = undefined;
			state.password = '';
			state.overwrite = false;
			retry = undefined;
		} catch (cause) {
			if (signal.aborted) return;
			const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
			if (allowOverwrite && !overwrite && code === 'WORKSPACE_FILE_EXISTS') {
				retry = () => perform(action, { overwrite: true, allowOverwrite, refresh, refreshOnError });
				state.overwrite = true;
			} else {
				if (refreshOnError) shared.changed();
				client.report(cause);
			}
		} finally {
			files.mutating.value = false;
		}
	}

	function allowsBatch(count: number): boolean {
		if (count <= workspaceFileBatchLimit) return true;
		if (!signal.aborted)
			ctx.app.log.report({
				level: 'warn',
				code: 'WORKSPACE_FILE_BATCH_LIMIT',
				params: { limit: workspaceFileBatchLimit },
				userVisible: true,
			});
		return false;
	}

	function open(
		kind: FileOperation,
		entries: FileEntry[],
		directory = files.path.value,
		format = 'zip',
		encrypted = false,
	) {
		if (files.mutating.value || (kind === 'remove' && !entries.length)) return;
		if (batchOperations.has(kind) && !allowsBatch(entries.length)) return;
		// All deletion entry points use this policy; direct deletion never opens a transient dialog.
		if (kind === 'remove' && !confirmDeletion()) return remove(entries);
		invalidateBrowse();
		Object.assign(state, {
			kind,
			entries: [...entries],
			directory: kind === 'rename' ? entries[0].path.replace(/\/[^/]+$/, '') || '/' : directory,
			name:
				kind === 'rename'
					? (entries[0]?.name ?? '')
					: kind === 'compress'
						? (entries.length === 1 ? entries[0].name : 'archive') + '.' + format
						: '',
			mode: ((entries[0]?.mode ?? 0o644) & 0o7777).toString(8),
			format,
			password: '',
			encrypted,
			replaceExisting: false,
			destination: directory,
			targets: [],
			method: 'auto',
			overwrite: false,
			browsing: false,
		});
	}

	const post = (suffix: string, data: unknown, id = sessionId) =>
		client.request('sessions/' + id + suffix, 'POST', data).then(() => {});

	async function startTransfer(suffix: string, data: unknown) {
		const task = await client.request('sessions/' + sessionId + suffix, 'POST', data, TransferTaskSchema);
		if (task) transfers?.accept([task]);
		return task;
	}

	function copy(entries: FileEntry[], operation: 'copy' | 'cut'): void {
		if (entries.length && allowsBatch(entries.length))
			shared.copy(
				sessionId,
				entries.map((entry) => entry.path),
				operation,
			);
	}

	function paste(directory = files.path.value) {
		const clipboard = shared.clipboard.value;
		if (!clipboard || !allowsBatch(clipboard.paths.length)) return;
		if (
			clipboard.sourceSessionId === sessionId &&
			clipboard.paths.some(
				(path) =>
					directory === (path.slice(0, path.lastIndexOf('/')) || '/') ||
					directory === path ||
					directory.startsWith(path + '/'),
			)
		) {
			client.report({ code: 'WORKSPACE_TRANSFER_SAME_PATH' });
			return;
		}
		return perform(
			async (overwrite) => {
				const task = await transfer(
					clipboard.sourceSessionId,
					clipboard.paths,
					directory,
					clipboard.operation === 'cut',
					overwrite,
				);
				if (transfers && task?.id) {
					const current = transfers.tasks.value.find((item) => item.id === task.id);
					if (current?.state === 'completed') shared.consumed(clipboard.generation);
					else if (!current || !['failed', 'canceled', 'unknown'].includes(current.state))
						pendingCuts.set(task.id, clipboard.generation);
				} else shared.consumed(clipboard.generation);
			},
			{ refresh: false },
		);
	}

	function transfer(
		sourceSessionId: string,
		paths: readonly string[],
		destination: string,
		move: boolean,
		overwrite: boolean,
	) {
		return startTransfer('/files/transfer', { sourceSessionId, paths, destination, move, overwrite });
	}

	function move(paths: readonly string[], directory: string) {
		if (!paths.length || !allowsBatch(paths.length)) return;
		return perform(
			async (overwrite) => {
				submittingMove.value = true;
				try {
					await transfer(sessionId, paths, directory, true, overwrite);
				} finally {
					submittingMove.value = false;
				}
			},
			{ refresh: false },
		);
	}

	function remove(entries: FileEntry[]) {
		const paths = entries.map((entry) => entry.path);
		return perform(() => post('/files/remove', { paths }), { allowOverwrite: false, refreshOnError: true });
	}

	async function save() {
		if (!valid.value || !state.kind) return;
		if (state.kind === 'remove') return remove(state.entries);
		if (
			(state.kind === 'mkdir' || state.kind === 'file') &&
			state.directory === files.path.value &&
			files.entries.value.some((entry) => entry.name === state.name)
		) {
			client.report({ code: 'WORKSPACE_FILE_EXISTS' });
			return;
		}
		const value = { ...state, entries: [...state.entries] },
			paths = value.entries.map((e) => e.path);
		const target = value.directory.replace(/\/$/, '') + '/' + value.name;
		const batchId = sendBatchId;
		const archive = value.kind === 'compress' || value.kind === 'extract';
		await perform(
			async (overwrite) => {
				switch (value.kind) {
					case 'mkdir':
					case 'file':
						await post('/files', { mutation: { operation: value.kind, path: target } });
						break;
					case 'rename':
						await post('/files', {
							mutation: { operation: 'rename', path: paths[0], destination: target },
						});
						break;
					case 'permissions':
						await post('/files/permissions', { paths, mode: parseInt(value.mode, 8) });
						break;
					case 'compress':
						await startTransfer('/files/compress', {
							paths,
							destination: target,
							format: value.format,
							password: value.encrypted ? value.password : undefined,
							overwrite,
						});
						break;
					case 'extract':
						await startTransfer('/files/extract', {
							archive: paths[0],
							destination: value.destination,
							format: value.format,
							password: value.password || undefined,
							overwrite: overwrite || value.replaceExisting,
						});
						break;
					case 'send': {
						const result = await client.request(
							'sessions/' + sessionId + '/files/send',
							'POST',
							{
								batchId,
								targets: [...value.targets],
								paths,
								destination: value.destination,
								method: value.method,
							},
							z.object({ tasks: z.array(TransferTaskSchema) }),
						);
						if (result) transfers?.accept(result.tasks);
						break;
					}
				}
			},
			{
				allowOverwrite: archive,
				refresh: !archive && value.kind !== 'send',
				refreshOnError: value.kind === 'permissions',
			},
		);
	}

	async function browse(directory = state.destination) {
		const id = state.kind === 'send' ? destinationSession.value?.id : sessionId;
		if (!id || state.reading || !['send', 'extract'].includes(state.kind ?? '')) return;
		const request = new AbortController();
		browseRequest = request;
		const active = AbortSignal.any([signal, request.signal]);
		state.reading = true;
		try {
			const result = await new WorkspaceClient(ctx, active).request(
				'sessions/' + id + '/directory?' + new URLSearchParams({ path: directory }),
				undefined,
				undefined,
				DirectorySchema,
			);
			if (active.aborted) return;
			state.destination = result.path;
			state.directories = result.entries.filter((e) => e.kind === 'directory');
			state.browsing = true;
		} catch (cause) {
			if (!active.aborted) client.report(cause);
		} finally {
			if (browseRequest === request) {
				browseRequest = undefined;
				state.reading = false;
			}
		}
	}

	function setFormat(value: string | undefined) {
		if (!value) return;
		const format = value === 'encrypted-zip' ? 'zip' : value;
		if (state.name.endsWith('.' + state.format)) state.name = state.name.slice(0, -state.format.length) + format;
		state.format = format;
		state.encrypted = value === 'encrypted-zip';
		if (!state.encrypted) state.password = '';
	}

	function connectDestination(): void {
		if (signal.aborted || state.kind !== 'send' || state.targets.length !== 1 || destinationSession.value) return;
		if (destinationConnection.value?.state === 'disconnected') void manager.retry(destinationOwner);
		else manager.openSession(destinationOwner, state.targets[0], 'destination');
	}

	return {
		setFormat,
		state,
		valid,
		sessions,
		servers,
		destinationSession,
		open,
		save,
		copy,
		paste,
		move,
		submittingMove,
		browse,
		destinationHost,
		connectingDestination,
		connectDestination,

		confirmDestination: () => manager.confirm(destinationOwner),

		cancelDestination: () => manager.closeSession(destinationOwner),

		close() {
			if (!files.mutating.value) {
				invalidateBrowse();
				state.kind = undefined;
				state.password = '';
				state.overwrite = false;
				retry = undefined;
			}
		},

		cancelOverwrite() {
			if (!files.mutating.value) {
				state.overwrite = false;
				retry = undefined;
			}
		},

		confirmOverwrite: () => state.overwrite && retry?.(),
	};
}

export type FileOperations = ReturnType<typeof useFileOperations>;
