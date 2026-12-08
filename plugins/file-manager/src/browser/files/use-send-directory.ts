import { PluginHttpError } from 'nexus-terminal/browser';
import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import type { FileSessionInfo } from '../../shared/file-session-types';
import { DirectorySchema, RemotePathSchema, type RemoteDirectory } from '../../shared/workspace-file-types';
import type { FileManagerWindow } from '../file-manager-window';
import { WorkspaceClient } from '../workspace-client';
import { workspaceUuid } from '../workspace-uuid';

export function useSendDirectory(
	manager: Pick<FileManagerWindow, 'context' | 'get' | 'openSession' | 'closeSession' | 'confirm'>,
	sessions: Readonly<Ref<readonly FileSessionInfo[]>>,
	signal: AbortSignal,
) {
	const owner = workspaceUuid();
	const client = new WorkspaceClient(manager.context, signal);
	const target = shallowRef<{ connectionId: string; path: string }>();
	const listing = shallowRef<RemoteDirectory>();
	const waiting = ref(false);
	const reading = ref(false);
	const temporary = computed(() => manager.get(owner));
	const connecting = computed(() => waiting.value || temporary.value?.state === 'opening');
	const host = computed(() => temporary.value?.host);
	const session = computed(() => {
		const connectionId = target.value?.connectionId;
		if (temporary.value?.connectionId === connectionId && temporary.value?.state === 'connected')
			return temporary.value.session;
		return sessions.value.find((item) => item.connectionId === connectionId);
	});
	let request: AbortController | undefined;
	let closing: Promise<void> | undefined;

	function cancelRead() {
		request?.abort();
		request = undefined;
		reading.value = false;
	}

	function close() {
		cancelRead();
		target.value = undefined;
		listing.value = undefined;
		waiting.value = false;
		if (manager.get(owner)) closing = manager.closeSession(owner).catch(client.report);
	}

	async function open(connectionId: string, path: string) {
		if (signal.aborted) return;
		close();
		const selection = { connectionId, path: RemotePathSchema.safeParse(path).success ? path : '.' };
		target.value = selection;
		if (session.value) return;
		waiting.value = true;
		await closing;
		if (signal.aborted || target.value !== selection) return;
		if (!session.value) manager.openSession(owner, connectionId, 'destination');
		waiting.value = false;
	}

	async function browse(path: string, initial = false) {
		const activeSession = session.value;
		if (!activeSession || request || signal.aborted || !RemotePathSchema.safeParse(path).success) return;
		const controller = new AbortController();
		request = controller;
		reading.value = true;
		const active = AbortSignal.any([signal, controller.signal]);
		const reader = new WorkspaceClient(manager.context, active);

		const read = (directory: string) =>
			reader.request(
				'sessions/' + activeSession.id + '/directory?' + new URLSearchParams({ path: directory }),
				undefined,
				undefined,
				DirectorySchema,
			);

		try {
			const result = await read(path).catch((cause: unknown) => {
				active.throwIfAborted();
				if (
					initial &&
					path !== '.' &&
					cause instanceof PluginHttpError &&
					[
						'WORKSPACE_FILE_NOT_FOUND',
						'WORKSPACE_NOT_A_DIRECTORY',
						'WORKSPACE_FILE_PERMISSION_DENIED',
					].includes(cause.code)
				)
					return read('.');
				throw cause;
			});
			if (!active.aborted)
				listing.value = {
					path: result.path,
					entries: result.entries.filter(({ kind }) => kind === 'directory'),
				};
		} catch (cause) {
			if (!active.aborted) client.report(cause);
		} finally {
			if (request === controller) {
				request = undefined;
				reading.value = false;
			}
		}
	}

	watch(
		() => session.value?.id,
		(id) => {
			cancelRead();
			listing.value = undefined;
			if (id && target.value) void browse(target.value.path, true);
		},
		{ flush: 'sync' },
	);
	signal.addEventListener('abort', close, { once: true });
	onScopeDispose(() => {
		signal.removeEventListener('abort', close);
		close();
	});

	return {
		target,
		listing,
		connecting,
		reading,
		host,
		open,
		close,
		browse,

		confirm: () => manager.confirm(owner),
	};
}
