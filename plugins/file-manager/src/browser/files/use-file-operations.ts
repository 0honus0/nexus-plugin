import { TransferTaskSchema, type SendMethod } from '../../shared/workspace-transfer-types';
import { z } from 'zod';
import { useWorkspaceTransfers } from '../transfers/workspace-transfers';
import { computed, reactive, onScopeDispose, ref, shallowRef, watch } from 'vue';
import type { FileManagerWindow } from '../file-manager-window.js';
import type { FileEntry } from '../../shared/workspace-file-types';
import { RemoteNameSchema } from '../../shared/workspace-file-types';
import { SendFilesSchema, type SendFiles } from '../../shared/workspace-file-operation-types';
import { FileClient } from '../file-client';
import { useWorkspaceFilesState } from './workspace-files-state';
import { useSendDirectory } from './use-send-directory';
import { workspaceUuid } from '../workspace-uuid';

export type FileOperation = 'mkdir' | 'file' | 'rename' | 'remove' | 'permissions' | 'compress' | 'extract' | 'send';

/** Dialog state captures a selection. Menu changes never retarget an in-flight operation. */
export function useFileOperations(
	manager: Pick<FileManagerWindow, 'context' | 'get' | 'openFileSession' | 'closeSession' | 'confirm'>,
	sessionId: string,
	signal: AbortSignal,
	files: {
		path: { value: string };
		entries: { value: readonly FileEntry[] };
		mutating: { value: boolean };
	},
	confirmDeletion: () => boolean = () => true,
) {
	const lifetime = new AbortController();
	signal = AbortSignal.any([signal, lifetime.signal]);
	const { context: ctx } = manager;
	onScopeDispose(() => lifetime.abort());
	const shared = useWorkspaceFilesState(),
		client = new FileClient(ctx, signal);
	let browseRequest: AbortController | undefined;
	const transfers = useWorkspaceTransfers();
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
		targetDirectories: new Map<string, string>(),
		method: 'auto' as SendMethod,
		overwrite: false,
		browsing: false,
		directories: shallowRef<FileEntry[]>([]),
		reading: false,
	});
	const submittingMove = ref(false);
	let retry: (() => Promise<void>) | undefined;
	let sendBatchId = workspaceUuid();
	const sendDirectory = useSendDirectory(manager, signal);
	const servers = computed(() => {
		const source = shared.sessions.value.find((session) => session.id === sessionId)?.connectionId;
		return shared.connections.value.filter((connection) => connection.type === 'ssh' && connection.id !== source);
	});
	// Freeze only the selected revisions. Refreshing an unrelated profile
	// must not change the batch ID used to reconcile lost receipts.
	const selected = shallowRef<{ connectionId: string; expectedUpdatedAt: number }[]>([]);
	watch(
		() => state.targets,
		(ids) => {
			const versions = new Map(servers.value.map(({ id, updatedAt }) => [id, updatedAt]));
			selected.value = ids.map((connectionId) => ({
				connectionId,
				expectedUpdatedAt: versions.get(connectionId) ?? -1,
			}));
		},
		{ flush: 'sync' },
	);
	const sendTargets = computed(() =>
		selected.value.map(({ connectionId, expectedUpdatedAt }) => ({
			connectionId,
			expectedUpdatedAt,
			destination: state.targetDirectories.get(connectionId) ?? state.destination,
		})),
	);
	watch(
		servers,
		(available, previous) => {
			if (state.kind !== 'send') return;
			const versions = new Map(available.map(({ id, updatedAt }) => [id, updatedAt]));
			const remaining = selected.value.filter(
				({ connectionId, expectedUpdatedAt }) => versions.get(connectionId) === expectedUpdatedAt,
			);
			if (remaining.length !== state.targets.length)
				state.targets = remaining.map(({ connectionId }) => connectionId);
			for (const { id, updatedAt } of previous) {
				if (versions.get(id) !== updatedAt) state.targetDirectories.delete(id);
			}
		},
		{ flush: 'sync' },
	);
	const valid = computed(() => {
		if (state.kind === 'remove') return state.entries.length > 0;
		if (state.kind === 'permissions') return /^[0-7]{3,4}$/.test(state.mode);
		if (state.kind === 'send') {
			const available = new Set(servers.value.map(({ id }) => id));
			return (
				SendFilesSchema.shape.targets.safeParse(sendTargets.value).success &&
				state.targets.every((id) => available.has(id))
			);
		}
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

	watch(() => state.destination, invalidateBrowse, { flush: 'sync' });
	watch(
		[() => state.kind, () => state.targets],
		([kind, targets]) => {
			const target = sendDirectory.target.value;
			if (target && (kind !== 'send' || !targets.includes(target.connectionId))) sendDirectory.close();
		},
		{ flush: 'sync' },
	);
	watch([sendTargets, () => state.method], () => (sendBatchId = workspaceUuid()), {
		flush: 'sync',
	});

	async function perform(
		action: (overwrite: boolean) => Promise<void>,
		{ overwrite = false, allowOverwrite = true } = {},
	) {
		if (files.mutating.value) return;
		files.mutating.value = true;
		invalidateBrowse();
		try {
			await action(overwrite);
			if (signal.aborted) return;
			state.kind = undefined;
			state.password = '';
			state.overwrite = false;
			retry = undefined;
		} catch (cause) {
			if (signal.aborted) return;
			const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
			if (allowOverwrite && !overwrite && code === 'WORKSPACE_FILE_EXISTS') {
				retry = () => perform(action, { overwrite: true, allowOverwrite });
				state.overwrite = true;
			} else client.report(cause);
		} finally {
			files.mutating.value = false;
		}
	}

	function open(
		kind: FileOperation,
		entries: FileEntry[],
		directory = files.path.value,
		format = 'zip',
		encrypted = false,
	) {
		if (files.mutating.value || (kind === 'remove' && !entries.length)) return;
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
			targetDirectories: new Map<string, string>(),
			method: 'auto',
			overwrite: false,
			browsing: false,
		});
	}

	const post = (suffix: string, data: unknown, id = sessionId) =>
		client.request('sessions/' + id + suffix, 'POST', data).then(() => {});

	async function startTransfer(suffix: string, data: unknown) {
		const task = await client.request('sessions/' + sessionId + suffix, 'POST', data, TransferTaskSchema);
		transfers?.accept(task.batchId);
		return task;
	}

	function copy(entries: FileEntry[], operation: 'copy' | 'cut'): void {
		if (entries.length)
			shared.copy(
				sessionId,
				entries.map((entry) => entry.path),
				operation,
			);
	}

	function paste(directory = files.path.value) {
		const clipboard = shared.clipboard.value;
		if (!clipboard) return;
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
		return perform(async (overwrite) => {
			const task = await transfer(
				clipboard.sourceSessionId,
				clipboard.paths,
				directory,
				clipboard.operation === 'cut',
				overwrite,
			);
			if (clipboard.operation === 'cut') transfers?.trackCut(task, clipboard.generation);
		});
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
		if (!paths.length) return;
		return perform(async (overwrite) => {
			submittingMove.value = true;
			try {
				await transfer(sessionId, paths, directory, true, overwrite);
			} finally {
				submittingMove.value = false;
			}
		});
	}

	function remove(entries: FileEntry[]) {
		const paths = entries.map((entry) => entry.path);
		return perform(() => post('/files/remove', { paths }), { allowOverwrite: false });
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
		const targets = sendTargets.value;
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
						const input: SendFiles = { batchId, targets, paths, method: value.method };
						await client.request(
							'sessions/' + sessionId + '/files/send',
							'POST',
							input,
							z.object({ tasks: z.array(TransferTaskSchema) }),
						);
						transfers?.accept(batchId);
						break;
					}
				}
			},
			{ allowOverwrite: archive },
		);
	}

	async function browse(directory = state.destination) {
		if (state.kind !== 'extract' || state.reading) return;
		const request = new AbortController();
		browseRequest = request;
		const active = AbortSignal.any([signal, request.signal]);
		state.reading = true;
		try {
			const result = await client.directory(sessionId, directory, active);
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

	return {
		setFormat,
		state,
		valid,
		servers,
		sendDirectory,
		open,
		save,
		copy,
		paste,
		move,
		submittingMove,
		browse,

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
