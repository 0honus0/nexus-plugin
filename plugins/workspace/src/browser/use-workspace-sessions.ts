import { ref, shallowRef, computed, onScopeDispose, watch } from 'vue';
import { PluginHttpError, type PluginContextApi } from 'nexus-terminal/browser';
import type { PluginWindowApi } from 'nexus-terminal/browser';
import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
import {
	SessionListResponseSchema,
	SessionCreateResultSchema,
	SessionSchema,
	WorkspaceSessionsTopic,
	type HostConfirmation,
	type SessionInfo,
} from '../shared/workspace-types';
import { acceptWorkspaceHost, type WorkspaceHostTrust } from './workspace-host-trust';
import { WorkspaceClient } from './workspace-client';
import type { WorkspaceSessionPresentation } from '../shared/workspace-layout-types';

/** View navigation never releases a session. Only close, suspend or view disposal changes ownership. */
export function useWorkspaceSessions(props: {
	ctx: PluginContextApi;
	view: PluginWindowApi;
	filesOnly?: boolean;
	hasTransfers?: (id?: string) => boolean;
	prepareSuspend?: (id: string) => WorkspaceSessionPresentation | undefined;
}) {
	const connections = shallowRef<ConnectionsClientApi>(),
		credentials = shallowRef<CredentialsClientApi>(),
		sessions = ref<SessionInfo[]>([]),
		tabs = ref<SessionInfo[]>([]),
		active = ref('home'),
		selected = ref(''),
		connecting = ref(false),
		suspending = ref<string>(),
		marking = ref<string>(),
		closingWindow = ref(false),
		host = shallowRef<HostConfirmation>();
	let trust: WorkspaceHostTrust = {};
	const controller = new AbortController(),
		signal = AbortSignal.any([controller.signal, props.view.signal, props.ctx.signal]);
	const client = new WorkspaceClient(props.ctx, signal);
	const { request, report } = client;
	const mode = props.filesOnly ? 'files' : 'terminal';

	const busySessions = ref<Record<string, boolean>>({});
	const tabIds = computed(() => new Set(tabs.value.map(({ id }) => id)));
	const sessionsById = computed(() => new Map(sessions.value.map((session) => [session.id, session])));
	const connectionsLoaded = computed(() => connections.value?.loaded.value ?? false);
	const desktopAvailable = computed(() => connections.value?.desktopAvailable.value ?? false);
	const connectionsReadFailed = ref(false);
	let readConnections: (() => Promise<void>) | undefined;
	const confirmOpen = ref(false);
	const suspendedClose = ref<SessionInfo>();
	const removingSuspended = ref(false);
	let resolveConfirmation: ((value: boolean) => void) | undefined;
	let activateConnection = true;

	function hasTransfers(id?: string): boolean {
		const owned = id ? [id] : tabs.value.map((tab) => tab.id);
		return owned.some(
			(sessionId) =>
				props.hasTransfers?.(sessionId) ||
				busySessions.value[sessionId] ||
				(sessionsById.value.get(sessionId)?.transfers ?? 0) > 0,
		);
	}

	function confirmTransfers(id?: string) {
		if (!hasTransfers(id)) return Promise.resolve(true);
		if (resolveConfirmation) return Promise.resolve(false);
		confirmOpen.value = true;
		return new Promise<boolean>((resolve) => {
			resolveConfirmation = resolve;
		});
	}

	function answer(value: boolean) {
		confirmOpen.value = false;
		resolveConfirmation?.(value);
		resolveConfirmation = undefined;
	}

	let releasingWindow = false;
	let deferredSnapshot: SessionInfo[] | undefined;
	let foregroundId: string | undefined;

	function rememberForeground() {
		foregroundId =
			tabIds.value.has(active.value) && !suspending.value && !closingWindow.value ? active.value : undefined;
	}

	function visibilityChanged() {
		if (document.hidden) rememberForeground();
	}

	if (mode === 'terminal' && typeof document !== 'undefined') {
		document.addEventListener('visibilitychange', visibilityChanged);
		window.addEventListener('pagehide', rememberForeground);
		onScopeDispose(() => {
			document.removeEventListener('visibilitychange', visibilityChanged);
			window.removeEventListener('pagehide', rememberForeground);
		});
		watch(active, (id) => {
			if (id !== foregroundId) foregroundId = undefined;
		});
	}
	const stopCloseCheck = props.view.onBeforeClose(async (event) => {
		if (
			suspending.value ||
			marking.value ||
			removingSuspended.value ||
			suspendedClose.value ||
			connecting.value ||
			closingWindow.value
		) {
			event.preventDefault();
			return;
		}
		closingWindow.value = true;
		try {
			if (!(await confirmTransfers()) || signal.aborted) {
				event.preventDefault();
				return;
			}
			releasingWindow = true;
			const ids = tabs.value.map((tab) => tab.id);
			const results = await Promise.allSettled(ids.map(releaseTab));
			if (signal.aborted) return;
			const released = new Set(ids.filter((_, index) => results[index].status === 'fulfilled'));
			removeTabs(released);
			const failure = results.find((result) => result.status === 'rejected');
			if (failure) throw failure.reason;
		} catch (cause) {
			report(cause);
			event.preventDefault();
		} finally {
			releasingWindow = false;
			if (deferredSnapshot && !signal.aborted) reconcileSessions(deferredSnapshot);
			deferredSnapshot = undefined;
			closingWindow.value = false;
		}
	});
	// Forced disposal is handled by backend attachment close/grace. Never send a
	// late unconditional DELETE: a marked session may already have been resumed.
	const stop = props.ctx.use({ connections: ['@nexus-terminal/connections', 'connections'] }, (scope) => {
		const readSignal = AbortSignal.any([signal, scope.signal]);
		if (readSignal.aborted) return;
		const client = scope.plugin.connections;

		function forgetConnection() {
			if (connections.value !== client) return;
			readConnections = undefined;
			connectionsReadFailed.value = false;
			connections.value = undefined;
		}

		// Service proxies already reject reads when aborted. Drop the reference before
		// Vue evaluates a watcher, without waiting for asynchronous scope disposal.
		readSignal.addEventListener('abort', forgetConnection, { once: true });
		scope.onDispose(() => {
			readSignal.removeEventListener('abort', forgetConnection);
			forgetConnection();
		});
		connections.value = client;
		readConnections = async () => {
			if (readSignal.aborted) return;
			connectionsReadFailed.value = false;
			try {
				await client.refresh(readSignal);
			} catch (cause) {
				if (readSignal.aborted) return;
				connectionsReadFailed.value = true;
				report(cause);
			}
		};
		if (!client.loaded.value) void readConnections();
	});

	const stopCredentials = props.ctx.use({ credentials: ['@nexus-terminal/credentials', 'credentials'] }, (scope) => {
		const readSignal = AbortSignal.any([signal, scope.signal]);
		if (readSignal.aborted) return;
		const client = scope.plugin.credentials;

		function forgetCredentials() {
			if (credentials.value !== client) return;
			credentials.value = undefined;
		}

		readSignal.addEventListener('abort', forgetCredentials, { once: true });
		scope.onDispose(() => {
			readSignal.removeEventListener('abort', forgetCredentials);
			forgetCredentials();
		});
		credentials.value = client;
	});

	function retryConnections(): void {
		void readConnections?.();
	}

	function reconcileSessions(items: SessionInfo[]) {
		if (releasingWindow) {
			deferredSnapshot = items;
			return;
		}
		sessions.value = items.filter(matchesMode);
		tabs.value = tabs.value.flatMap((tab) => {
			const current = sessionsById.value.get(tab.id);
			if (!current) return [];
			if (current.state !== 'suspended') return [current];
			// Reattach the foreground tab in place after a mobile suspension.
			const restoring =
				current.markedForSuspend &&
				current.terminal === 'running' &&
				(tab.state === 'suspended' || tab.id === foregroundId);
			return restoring && suspending.value !== tab.id ? [current] : [];
		});
		for (const id of Object.keys(busySessions.value)) {
			if (!tabIds.value.has(id)) delete busySessions.value[id];
		}
		if (active.value !== 'home' && !tabIds.value.has(active.value)) active.value = tabs.value[0]?.id ?? 'home';
	}

	function matchesMode(session: SessionInfo): boolean {
		return session.mode === mode;
	}

	const stopState = props.ctx.app.state.subscribe(
		WorkspaceSessionsTopic,
		SessionListResponseSchema,
		{
			updated: ({ items }) => reconcileSessions(items),

			unconfirmed(reason) {
				// The server retires all sessions when the topic is withdrawn.
				// Preserve the tabs through an ordinary transport reconnect.
				if (reason === 'unavailable') reconcileSessions([]);
			},
		},
		signal,
	);
	onScopeDispose(() => {
		stop();
		stopCredentials();
		stopState();
		stopCloseCheck();
		answer(false);
		controller.abort();
	});
	const savedConnections = computed<Connection[]>(
		() =>
			connections.value?.catalog.value.connections.map((connection) => ({
				...connection,
				tags: [...connection.tags],
			})) ?? [],
	);
	const markedSessions = computed(() => sessions.value.filter((s) => s.markedForSuspend));
	const suspended = computed(() =>
		markedSessions.value.filter((s) => s.state === 'suspended' && !tabIds.value.has(s.id)),
	);
	watch(savedConnections, (items) => {
		if (selected.value && !items.some((c) => c.id === selected.value)) {
			selected.value = '';
			host.value = undefined;
			trust = {};
		}
	});

	async function manage() {
		try {
			await connections.value?.openManager();
		} catch (e) {
			report(e);
		}
	}

	function start(id: string, activate = true) {
		if (connecting.value || closingWindow.value || suspending.value) return;
		const connection = savedConnections.value.find((c) => c.id === id);
		if (!connection || connection.type !== 'ssh') return;
		if (!connection.credentialId) {
			void editCredential(id);
			return;
		}
		selected.value = id;
		trust = {};
		activateConnection = activate;
		void connect();
	}

	async function editCredential(connectionId: string) {
		props.ctx.app.log.report({
			level: 'warn',
			code: 'WORKSPACE_CREDENTIAL_REQUIRED',
			params: { connectionId },
		});
		try {
			await connections.value?.openEditor({ connectionId, reason: 'credential-required' });
		} catch (cause) {
			report(cause);
		}
	}

	function add(session: SessionInfo, activate = true) {
		if (
			!matchesMode(session) ||
			closingWindow.value ||
			suspending.value ||
			removingSuspended.value ||
			suspendedClose.value
		)
			return;
		if (!tabs.value.some((s) => s.id === session.id)) tabs.value.push(session);
		if (activate) active.value = session.id;
	}

	async function connect() {
		if (!selected.value || connecting.value || closingWindow.value || suspending.value) return;
		connecting.value = true;
		try {
			const { result: value } = await request(
				'sessions',
				'POST',
				{
					connectionId: selected.value,
					...(mode === 'files' && { mode }),
					...trust,
				},
				SessionCreateResultSchema,
			);
			signal.throwIfAborted();
			if (value.state === 'confirm-host') {
				host.value = value;
				return;
			}
			host.value = undefined;
			trust = {};
			add(value.session, activateConnection);
		} catch (cause) {
			if (cause instanceof PluginHttpError && cause.code === 'WORKSPACE_CREDENTIAL_REQUIRED')
				await editCredential(selected.value);
			else report(cause);
		} finally {
			connecting.value = false;
		}
	}

	function cancelHost() {
		host.value = undefined;
		trust = {};
	}

	function confirmHost() {
		if (!host.value || connecting.value) return;
		trust = acceptWorkspaceHost(trust, host.value);
		void connect();
	}

	async function releaseTab(id: string) {
		const presentation = mode === 'terminal' ? props.prepareSuspend?.(id) : undefined;
		const attachmentId = tabs.value.find((tab) => tab.id === id)?.attachmentId;
		signal.throwIfAborted();
		await request('sessions/' + id + '/release', 'POST', { presentation, attachmentId });
	}

	function removeTabs(ids: Set<string>) {
		tabs.value = tabs.value.filter((item) => !ids.has(item.id));
		if (ids.has(active.value)) active.value = tabs.value[0]?.id ?? 'home';
	}

	async function close(id: string) {
		if (
			suspending.value ||
			marking.value ||
			closingWindow.value ||
			suspendedClose.value ||
			connecting.value ||
			!(await confirmTransfers(id)) ||
			signal.aborted
		)
			return;
		try {
			if (suspending.value || marking.value || closingWindow.value || connecting.value) return;
			if (!tabs.value.some((item) => item.id === id)) return;
			suspending.value = id;
			try {
				await releaseTab(id);
				if (!signal.aborted) removeTabs(new Set([id]));
			} finally {
				suspending.value = undefined;
			}
		} catch (cause) {
			report(cause);
		}
	}

	function requestCloseSuspended(id: string) {
		if (suspending.value || marking.value || closingWindow.value || removingSuspended.value || suspendedClose.value)
			return;
		suspendedClose.value = suspended.value.find((session) => session.id === id);
	}

	async function confirmCloseSuspended() {
		const target = suspendedClose.value;
		if (!target || removingSuspended.value) return;
		removingSuspended.value = true;
		try {
			const path = 'sessions/' + target.id + '/suspended';
			const query = target.outputLogId ? '?' + new URLSearchParams({ logId: target.outputLogId }) : '';
			await request(path + query, 'DELETE');
			suspendedClose.value = undefined;
		} catch (cause) {
			report(cause);
		} finally {
			removingSuspended.value = false;
		}
	}

	function cancelCloseSuspended() {
		if (!removingSuspended.value) suspendedClose.value = undefined;
	}

	async function renameSuspended(target: SessionInfo, name: string) {
		const confirmed = await request(
			'sessions/' + target.id + '/suspended',
			'PATCH',
			{ name, logId: target.outputLogId },
			SessionSchema,
		);
		signal.throwIfAborted();

		const update = (item: SessionInfo) =>
			item.id === confirmed.id && item.name === target.name ? { ...item, name: confirmed.name } : item;

		sessions.value = sessions.value.map(update);
		tabs.value = tabs.value.map(update);
	}

	async function exportSuspended(target: SessionInfo) {
		if (!target.outputLogId) return;
		try {
			const query = new URLSearchParams({ logId: target.outputLogId });
			const response = await client.binary('sessions/' + target.id + '/history/export?' + query, {});
			const file = await response.blob();
			signal.throwIfAborted();
			const header = response.headers.get('content-disposition');
			const filename = header?.match(/filename\*=UTF-8''([^;]+)/iu)?.[1];
			const anchor = document.createElement('a');
			anchor.download = filename ? decodeURIComponent(filename) : 'ssh-session.log';
			const url = URL.createObjectURL(file);
			anchor.href = url;
			anchor.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch (cause) {
			report(cause);
		}
	}

	async function toggleSuspend(id: string) {
		const tab = tabs.value.find((item) => item.id === id);
		if (
			!tab ||
			tab.state !== 'attached' ||
			tab.terminal === 'closed' ||
			marking.value ||
			suspending.value ||
			closingWindow.value ||
			confirmOpen.value ||
			suspendedClose.value
		)
			return;
		marking.value = id;
		try {
			const confirmed = await request(
				'sessions/' + id + '/mark',
				'PATCH',
				{ marked: !tab.markedForSuspend, attachmentId: tab.attachmentId },
				SessionSchema,
			);
			signal.throwIfAborted();

			// The mutation response is authoritative for this field. Do not wait for
			// the state socket to deliver the same mark, or replace newer metadata.
			// A newer snapshot which already changed the mark wins.
			const update = (item: SessionInfo) =>
				item.id === confirmed.id && item.state === 'attached' && item.markedForSuspend === tab.markedForSuspend
					? { ...item, markedForSuspend: confirmed.markedForSuspend, outputLogId: confirmed.outputLogId }
					: item;

			if (confirmed.id === id && confirmed.state === 'attached') {
				sessions.value = sessions.value.map(update);
				tabs.value = tabs.value.map(update);
			}
		} catch (cause) {
			report(cause);
		} finally {
			marking.value = undefined;
		}
	}

	return {
		connections,
		credentials,
		connectionsLoaded,
		desktopAvailable,
		connectionsReadFailed,
		retryConnections,
		savedConnections,
		suspended,
		markedSessions,
		tabIds,
		tabs,
		active,
		selected,
		connecting,
		suspending,
		marking,
		closingWindow,
		suspendedClose,
		removingSuspended,
		requestCloseSuspended,
		confirmCloseSuspended,
		cancelCloseSuspended,
		renameSuspended,
		exportSuspended,
		host,
		busySessions,
		confirmOpen,
		answer,
		manage,
		report,
		start,
		add,
		confirmHost,
		cancelHost,
		close,
		toggleSuspend,
	};
}
