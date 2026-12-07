import { ref, shallowRef, computed, onScopeDispose, watch } from 'vue';
import { PluginHttpError, type PluginContextApi } from 'nexus-terminal/browser';
import type { PluginWindowApi } from 'nexus-terminal/browser';
import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
import type { HostConfirmation } from '../../../../shared/browser/connections/connection-view-types.js';
import {
	SessionListResponseSchema,
	SessionCreateResultSchema,
	SessionSchema,
	WorkspaceSessionsTopic,
	type SessionInfo,
} from '../shared/workspace-types';
import { acceptWorkspaceHost, type WorkspaceHostTrust } from './workspace-host-trust';
import { WorkspaceClient } from './workspace-client';
import type { WorkspaceSessionPresentation } from '../shared/workspace-layout-types';
import { readWithRetry } from '../../../../shared/browser/async/read-with-retry.mjs';

/** View navigation never releases a session. Only close, suspend or view disposal changes ownership. */
export function useWorkspaceSessions(props: {
	ctx: PluginContextApi;
	view: PluginWindowApi;
	hasPendingFiles?: (id?: string) => boolean;
	prepareSuspend?: (id: string) => WorkspaceSessionPresentation | undefined;
}) {
	const connections = shallowRef<ConnectionsClientApi>(),
		credentials = shallowRef<CredentialsClientApi>(),
		sessions = ref<SessionInfo[]>([]),
		tabs = ref<SessionInfo[]>([]),
		active = ref('home'),
		selected = ref(''),
		opening = shallowRef<AbortController>(),
		suspending = ref<string>(),
		marking = ref<string>(),
		closingWindow = ref(false),
		host = shallowRef<HostConfirmation>();
	let trust: WorkspaceHostTrust = {};
	const controller = new AbortController(),
		signal = AbortSignal.any([controller.signal, props.view.signal, props.ctx.signal]);
	const client = new WorkspaceClient(props.ctx, signal);
	const { request, report } = client;

	const connecting = computed(() => !!opening.value);
	const tabIds = computed(() => new Set(tabs.value.map(({ id }) => id)));
	const sessionsById = computed(() => new Map(sessions.value.map((session) => [session.id, session])));
	const connectionsLoaded = computed(() => connections.value?.loaded.value ?? false);
	const connectionsReadFailed = ref(false);
	let connectionsSignal: AbortSignal | undefined;
	const confirmOpen = ref(false);
	const suspendedClose = ref<SessionInfo>();
	const removingSuspended = ref(false);
	let resolveConfirmation: ((value: boolean) => void) | undefined;

	function confirmTransfers(id?: string) {
		if (!props.hasPendingFiles?.(id)) return Promise.resolve(true);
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

	let foregroundId: string | undefined;

	function rememberForeground() {
		foregroundId =
			tabIds.value.has(active.value) && !suspending.value && !closingWindow.value ? active.value : undefined;
	}

	watch(
		() => props.ctx.app.lifecycle.state.value.foreground,
		(foreground) => {
			if (!foreground) rememberForeground();
		},
		{ flush: 'sync' },
	);
	watch(active, (id) => {
		if (id !== foregroundId) foregroundId = undefined;
	});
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
			// Confirmed ordinary sessions release when the view closes their WebSocket.
			const releases = tabs.value
				.filter(
					({ state, attachmentId, markedForSuspend }) =>
						state !== 'attached' || !attachmentId || markedForSuspend,
				)
				.map(({ id, attachmentId, markedForSuspend }) => ({
					id,
					attachmentId,
					presentation: markedForSuspend ? props.prepareSuspend?.(id) : undefined,
				}));
			if (!releases.length) return;
			const ctx = props.ctx;
			const cancelRelease = props.view.onDispose(() => {
				if (event.defaultPrevented || ctx.signal.aborted) return;
				ctx.app.tasks.background('release-workspace-sessions', async (taskSignal) => {
					const client = new WorkspaceClient(ctx, taskSignal);
					const results = await Promise.allSettled(
						releases.map(({ id, ...body }) => client.request('sessions/' + id + '/release', 'POST', body)),
					);
					const failure = results.find((result) => result.status === 'rejected');
					if (failure) client.report(failure.reason);
				});
			});
			// Reuse the current close result to remove this cleanup if a later check vetoes closure.
			void props.view.requestClose().then(cancelRelease, cancelRelease);
		} catch (cause) {
			report(cause);
			event.preventDefault();
		} finally {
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
			connectionsSignal = undefined;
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
		connectionsSignal = readSignal;
		connections.value = client;

		async function readConnections() {
			connectionsReadFailed.value = false;
			try {
				await client.refresh(readSignal);
			} catch (cause) {
				if (!readSignal.aborted) connectionsReadFailed.value = true;
				throw cause;
			}
		}

		if (!client.loaded.value)
			void readWithRetry(props.ctx.app.log, readSignal, 'WORKSPACE_CONNECTIONS_READ_FAILED', readConnections);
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

	function reconcileSessions(items: SessionInfo[]) {
		sessions.value = items;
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
		if (active.value !== 'home' && !tabIds.value.has(active.value)) active.value = tabs.value[0]?.id ?? 'home';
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
			connections.value?.catalog.value.connections
				.filter(({ type }) => type === 'ssh')
				.map((connection) => ({ ...connection, tags: [...connection.tags] })) ?? [],
	);
	const markedSessions = computed(() => sessions.value.filter((s) => s.markedForSuspend));
	const suspended = computed(() =>
		markedSessions.value.filter((s) => s.state === 'suspended' && !tabIds.value.has(s.id)),
	);
	watch(savedConnections, (items) => {
		if (selected.value && !items.some((c) => c.id === selected.value)) cancelConnect();
	});

	function start(id: string) {
		if (connecting.value || closingWindow.value || suspending.value) return;
		const connection = savedConnections.value.find((c) => c.id === id);
		if (!connection) return;
		if (!connection.credentialId) {
			void editCredential(id);
			return;
		}
		selected.value = id;
		trust = {};
		void connect();
	}

	async function editCredential(connectionId: string) {
		const connectionApi = connections.value;
		const active = connectionsSignal;
		if (!connectionApi || !active || active.aborted) return;
		props.ctx.app.log.report({
			level: 'warn',
			code: 'WORKSPACE_CREDENTIAL_REQUIRED',
			params: { connectionId },
		});
		try {
			await connectionApi.openEditor(connectionId, active);
		} catch (cause) {
			if (!active.aborted) report(cause);
		}
	}

	function add(session: SessionInfo) {
		if (closingWindow.value || suspending.value || removingSuspended.value || suspendedClose.value) return;
		if (!tabs.value.some((s) => s.id === session.id)) tabs.value.push(session);
		active.value = session.id;
	}

	async function connect() {
		const connectionId = selected.value;
		if (!connectionId || opening.value || closingWindow.value || suspending.value) return;
		const connection = savedConnections.value.find(({ id }) => id === connectionId);
		const address = connection && { host: connection.host, port: connection.port };
		const attempt = new AbortController();
		const requestSignal = AbortSignal.any([signal, attempt.signal]);
		opening.value = attempt;
		try {
			const { result: value } = await new WorkspaceClient(props.ctx, requestSignal).request(
				'sessions',
				'POST',
				{
					connectionId,
					...trust,
				},
				SessionCreateResultSchema,
			);
			if (requestSignal.aborted) {
				if (!signal.aborted && value.state === 'created')
					await request('sessions/' + value.session.id + '/release', 'POST', {
						attachmentId: value.session.attachmentId,
					});
				return;
			}
			if (value.state === 'confirm-host') {
				host.value = address ? { ...value, address } : value;
				return;
			}
			host.value = undefined;
			trust = {};
			add(value.session);
		} catch (cause) {
			if (requestSignal.aborted) return;
			if (cause instanceof PluginHttpError && cause.code === 'WORKSPACE_CREDENTIAL_REQUIRED')
				await editCredential(connectionId);
			else report(cause);
		} finally {
			if (opening.value === attempt) opening.value = undefined;
		}
	}

	function cancelConnect() {
		const attempt = opening.value;
		opening.value = undefined;
		selected.value = '';
		host.value = undefined;
		trust = {};
		attempt?.abort();
	}

	function confirmHost() {
		if (!host.value || connecting.value) return;
		trust = acceptWorkspaceHost(trust, host.value);
		void connect();
	}

	async function releaseTab(id: string) {
		const presentation = props.prepareSuspend?.(id);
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
		connectionsReadFailed,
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
		confirmOpen,
		answer,
		report,
		start,
		add,
		confirmHost,
		cancelConnect,
		close,
		toggleSuspend,
	};
}
