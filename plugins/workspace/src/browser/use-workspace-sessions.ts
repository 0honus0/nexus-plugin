import { ref, shallowRef, computed, onScopeDispose, watch } from 'vue';
import { PluginHttpError, type PluginContextApi } from 'nexus-terminal/browser';
import type { PluginWindowApi } from 'nexus-terminal/browser';
import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
import {
	SessionListResponseSchema,
	SessionCreateResultSchema,
	SessionTestResultSchema,
	SessionSchema,
	WorkspaceSessionsTopic,
	type SessionInfo,
} from '../shared/workspace-types';
import type { HostConfirmation, HostTrust } from '@nexus-terminal/connections/ssh-host-trust';
import { WorkspaceClient } from './workspace-client';
import type { WorkspaceSessionPresentation } from '../shared/workspace-layout-types';

export type HostIdentity = HostConfirmation & { address?: Pick<Connection, 'host' | 'port'> };

/** View navigation never releases a session. Only close, suspend or view disposal changes ownership. */
export function useWorkspaceSessions(props: {
	ctx: PluginContextApi;
	view: PluginWindowApi;
	hasPendingFiles?: (id?: string) => boolean;
	prepareFileClose?: (id: string, attempt: AbortSignal) => boolean;
	prepareSuspend?: (id: string) => WorkspaceSessionPresentation | undefined;
}) {
	const connections = shallowRef<ConnectionsClientApi>(),
		credentials = shallowRef<CredentialsClientApi>(),
		sessions = ref<SessionInfo[]>([]),
		tabs = ref<SessionInfo[]>([]),
		active = ref('home'),
		selection = shallowRef<Connection>(),
		selected = computed(() => selection.value?.id ?? ''),
		opening = shallowRef<AbortController>(),
		suspending = ref<string>(),
		marking = ref<string>(),
		closingWindow = ref(false),
		host = shallowRef<HostIdentity>();
	let trust: HostTrust = {};
	const testing = ref(false);
	let rememberTarget = false;
	const rememberJumpHosts = new Set<string>();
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
	const editing = shallowRef<{ id: string; target: string; signal: AbortSignal }>();
	const tabLabels = shallowRef<string[]>([]);
	// Session broadcasts describe every window. Only our HTTP create (not yet
	// attached) or an accepted terminal socket can give this view ownership.
	const owned = new Map<string, string | undefined>();
	const recent: string[] = [];

	function confirmAttachment(id: string, attachmentId: string) {
		if (!signal.aborted && tabIds.value.has(id)) owned.set(id, attachmentId);
	}

	const numbers = new Map<string, { name: string; position: number; numbered: boolean }>();

	function selectRecent() {
		const available = new Set(
			tabs.value.filter((tab) => tab.terminal === 'running' && tab.state !== 'disconnected').map((tab) => tab.id),
		);
		active.value = recent.find((id) => available.has(id)) ?? recent[0] ?? 'home';
	}

	watch(
		tabs,
		(items) => {
			const names = new Map(items.map(({ id, name }) => [id, name]));
			for (const id of owned.keys()) if (!names.has(id)) owned.delete(id);
			for (const [id, entry] of numbers) if (names.get(id) !== entry.name) numbers.delete(id);
			for (let i = recent.length - 1; i >= 0; i--) if (!names.has(recent[i])) recent.splice(i, 1);
			// Keep the suffix for the lifetime of a duplicate, even when it is the only tab left.
			for (const { id, name } of items) {
				if (numbers.has(id)) continue;
				let position = 1;
				for (const entry of numbers.values()) {
					if (entry.name !== name) continue;
					entry.numbered = true;
					position = Math.max(position, entry.position + 1);
				}
				numbers.set(id, { name, position, numbered: position > 1 });
			}
			tabLabels.value = items.map(({ id, name }) => {
				const entry = numbers.get(id)!;
				return entry.numbered ? name + ' · ' + entry.position : name;
			});
		},
		{ flush: 'sync' },
	);
	const confirmOpen = ref(false);
	const suspendedClose = ref<SessionInfo & { actionName: string }>();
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
	watch(
		active,
		(id) => {
			if (id !== foregroundId) foregroundId = undefined;
			if (id !== 'home') editing.value = undefined;
			if (!tabIds.value.has(id)) return;
			const previous = recent.indexOf(id);
			if (previous !== -1) recent.splice(previous, 1);
			recent.unshift(id);
		},
		{ flush: 'sync' },
	);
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
					({ id, state, markedForSuspend }) =>
						owned.has(id) && (state !== 'attached' || !owned.get(id) || markedForSuspend),
				)
				.map(({ id, markedForSuspend }) => ({
					id,
					attachmentId: owned.get(id),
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
			editing.value = undefined;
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
			void readConnections().catch(() => {
				if (!readSignal.aborted)
					props.ctx.app.log.report({
						level: 'error',
						code: 'WORKSPACE_CONNECTIONS_READ_FAILED',
						userVisible: true,
						retry: { signal: readSignal, run: readConnections },
					});
			});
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
		if (active.value !== 'home' && !tabIds.value.has(active.value)) selectRecent();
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
		() => connections.value?.catalog.value.connections.filter(({ type }) => type === 'ssh') ?? [],
	);
	const markedSessions = computed(() => sessions.value.filter((s) => s.markedForSuspend));
	const suspended = computed(() =>
		markedSessions.value.filter((s) => s.state === 'suspended' && !tabIds.value.has(s.id)),
	);
	watch(savedConnections, (items) => {
		const pending = selection.value;
		if (pending) {
			const current = items.find((c) => c.id === pending.id);
			if (!current || (host.value && current.updatedAt !== pending.updatedAt)) cancelConnect();
		}
		const editor = editing.value;
		if (editor && (!items.some((c) => c.id === editor.target) || !items.some((c) => c.id === editor.id)))
			editing.value = undefined;
	});

	const changingTabs = () =>
		closingWindow.value || suspending.value || removingSuspended.value || suspendedClose.value;

	function start(id: string, testOnly = false) {
		if (signal.aborted || connecting.value || changingTabs() || editing.value) return;
		const connection = savedConnections.value.find((c) => c.id === id);
		if (!connection) return;
		testing.value = testOnly;
		rememberTarget = false;
		rememberJumpHosts.clear();
		const missing = connection.credentialTarget;
		if (missing) return editCredential(missing, id);
		selection.value = connection;
		trust = {};
		void connect();
	}

	function editCredential(id: string, target: string) {
		const owner = connectionsSignal;
		if (!owner || owner.aborted || active.value !== 'home') return;
		host.value = undefined;
		trust = {};
		editing.value = { id, target, signal: owner };
	}

	function finishEditor(saved?: Connection) {
		const editor = editing.value;
		editing.value = undefined;
		if (
			!editor ||
			editor.signal.aborted ||
			active.value !== 'home' ||
			saved?.id !== editor.id ||
			saved.credentialTarget === editor.id
		)
			return;
		const connection = savedConnections.value.find((item) => item.id === editor.target);
		if (!connection || connection.credentialTarget === editor.id) return;
		start(editor.target, testing.value);
	}

	function add(session: SessionInfo) {
		if (changingTabs()) return;
		if (!tabs.value.some((s) => s.id === session.id)) tabs.value = [...tabs.value, session];
		active.value = session.id;
	}

	async function connect() {
		// Retain the revision the user chose across every host confirmation.
		const connection = selection.value;
		if (!connection || opening.value || changingTabs()) return;
		const { id: connectionId, updatedAt } = connection;

		const current = () =>
			savedConnections.value.some((item) => item.id === connectionId && item.updatedAt === updatedAt);

		if (!current()) return cancelConnect();
		const attempt = new AbortController();
		const requestSignal = AbortSignal.any([signal, attempt.signal]);
		opening.value = attempt;
		try {
			const api = new WorkspaceClient(props.ctx, requestSignal);
			const body = { connectionId, expectedUpdatedAt: updatedAt, ...trust };
			const { result: value } = testing.value
				? await api.request(
						'sessions/test',
						'POST',
						{ ...body, rememberTarget, rememberJumpHosts: [...rememberJumpHosts] },
						SessionTestResultSchema,
					)
				: await api.request('sessions', 'POST', body, SessionCreateResultSchema);
			if (requestSignal.aborted) {
				if (!signal.aborted && value.state === 'created')
					await request('sessions/' + value.session.id + '/release', 'POST', {
						attachmentId: value.session.attachmentId,
					});
				return;
			}
			if (value.state === 'confirm-host') {
				if (!current()) return cancelConnect();
				host.value = { ...value, address: { host: connection.host, port: connection.port } };
				return;
			}
			host.value = undefined;
			trust = {};
			if (value.state === 'tested') {
				props.ctx.app.log.report({
					level: 'info',
					code: 'WORKSPACE_TEST_SUCCEEDED',
					params: { name: connection.name, ms: value.durationMs },
					userVisible: true,
				});
				return;
			}
			add(value.session);
			if (tabIds.value.has(value.session.id)) owned.set(value.session.id, undefined);
		} catch (cause) {
			if (requestSignal.aborted) return;
			host.value = undefined;
			trust = {};
			if (cause instanceof PluginHttpError && cause.code === 'WORKSPACE_RECONNECT_TARGET_CHANGED') {
				cancelConnect();
				report(cause);
				return;
			}
			if (cause instanceof PluginHttpError && cause.code === 'WORKSPACE_CREDENTIAL_REQUIRED')
				editCredential(
					savedConnections.value.find((item) => item.id === connectionId)?.credentialTarget ?? connectionId,
					connectionId,
				);
			else report(cause);
		} finally {
			if (opening.value === attempt) opening.value = undefined;
		}
	}

	function cancelConnect() {
		editing.value = undefined;
		const attempt = opening.value;
		opening.value = undefined;
		selection.value = undefined;
		host.value = undefined;
		trust = {};
		attempt?.abort();
	}

	function confirmHost(remember = false) {
		if (!host.value || connecting.value || !connections.value) return;
		if (testing.value) {
			const jump = host.value.jump?.connectionId;
			if (!jump) rememberTarget = remember;
			else if (remember) rememberJumpHosts.add(jump);
			else rememberJumpHosts.delete(jump);
		}
		trust = connections.value.acceptHost(trust, host.value);
		void connect();
	}

	async function releaseTab(id: string) {
		if (!owned.has(id)) return;
		const attachmentId = owned.get(id);
		const presentation = props.prepareSuspend?.(id);
		signal.throwIfAborted();
		try {
			await request('sessions/' + id + '/release', 'POST', { presentation, attachmentId });
		} catch (cause) {
			// After a handoff this tab can be closed locally. Never release
			// the new attachment or dismiss a tab we reattached in the meantime.
			const current = sessionsById.value.get(id);
			if (
				cause instanceof PluginHttpError &&
				cause.status === 409 &&
				cause.code === 'WORKSPACE_SESSION_BUSY' &&
				attachmentId &&
				owned.get(id) === attachmentId &&
				current?.state === 'attached' &&
				current.attachmentId &&
				current.attachmentId !== attachmentId
			)
				return;
			throw cause;
		}
	}

	function removeTabs(ids: Set<string>) {
		tabs.value = tabs.value.filter((item) => !ids.has(item.id));
		if (ids.has(active.value)) selectRecent();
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
			const attempt = new AbortController();
			if (props.prepareFileClose?.(id, attempt.signal) === false) return;
			suspending.value = id;
			try {
				await releaseTab(id);
				if (!signal.aborted) removeTabs(new Set([id]));
			} finally {
				suspending.value = undefined;
				attempt.abort();
			}
		} catch (cause) {
			report(cause);
		}
	}

	function requestCloseSuspended(id: string, actionName: string) {
		if (changingTabs() || marking.value || connecting.value || host.value) return;
		const target = suspended.value.find((session) => session.id === id);
		// Keep the selected row's label even if the list changes while confirming.
		if (target) suspendedClose.value = { ...target, actionName };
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
		// Compare with the draft opened by this window, not a new name from the state topic.
		if (name === target.name.trim()) return;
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
		const attachmentId = owned.get(id);
		if (
			!attachmentId ||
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
				{ marked: !tab.markedForSuspend, attachmentId },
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

			if (
				confirmed.id === id &&
				confirmed.state === 'attached' &&
				confirmed.attachmentId === attachmentId &&
				owned.get(id) === attachmentId
			) {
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
		editing,
		finishEditor,
		tabLabels,
		selectRecent,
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
		testing,
		confirmHost,
		confirmAttachment,
		cancelConnect,
		close,
		toggleSuspend,
	};
}
