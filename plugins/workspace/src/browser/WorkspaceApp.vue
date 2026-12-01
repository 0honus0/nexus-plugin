<script setup lang="ts">
	import { useWindowSize } from '@vueuse/core';
	import { Terminal, Home, Pause, Play, ArrowDownUp, FolderOpen } from '@lucide/vue';
	import { UiButton, UiDialog, UiField, UiInput } from 'nexus-terminal/browser/ui';
	import type { PluginContextApi } from 'nexus-terminal/browser';
	import type { PluginWindowProps } from 'nexus-terminal/browser';
	import type { WorkspaceI18n } from './workspace-i18n';
	import type { FileManagerOpenFile } from './file-manager-api.js';
	import { computed, inject, onScopeDispose, provide, defineComponent, h, ref, watch } from 'vue';
	import { WorkspaceFilesState, workspaceFilesStateKey } from './files/workspace-files-state';
	import { WorkspaceTransfers, workspaceTransfersKey } from './transfers/workspace-transfers';
	import TransferCenter from './transfers/TransferCenter.vue';
	import { LayoutProfiles } from '../shared/layout-types.js';
	import { workspaceSessionTabsKey } from './workspace-session-tabs-key';
	import WorkspaceHome from './WorkspaceHome.vue';
	import WorkspaceHostTrust from './WorkspaceHostTrust.vue';
	import WorkspaceConnectionDialog from './WorkspaceConnectionDialog.vue';
	import WorkspaceSuspendedSessions from './WorkspaceSuspendedSessions.vue';
	import WorkspaceRetainedOutput from './WorkspaceRetainedOutput.vue';
	import { useWorkspaceSessions } from './use-workspace-sessions';
	import { sessionTabStatus, type AttachmentStatus } from './session-tab-status';
	import { workspaceLayoutStateKey } from './presentation/workspace-layout-state';
	import { SessionRenameSchema, type SessionInfo } from '../shared/workspace-types';
	const props = defineProps<
		PluginWindowProps & {
			ctx: PluginContextApi;
			i18n: WorkspaceI18n;
			filesOnly?: boolean;
			openFile?: FileManagerOpenFile;
		}
	>();
	const { t } = props.i18n;
	const layouts = inject(workspaceLayoutStateKey)!;
	onScopeDispose(layouts.saveInBackground);
	const { component: WorkspaceSessionTabs, preload: preloadTabs } = inject(workspaceSessionTabsKey)!;
	let filesState: WorkspaceFilesState | undefined;
	const transfers = new WorkspaceTransfers(props.ctx, props.view.signal, () => filesState?.changed());
	provide(workspaceTransfersKey, transfers);
	onScopeDispose(transfers.dispose);
	const { width: viewportWidth } = useWindowSize();
	const narrowTransfers = computed(() => viewportWidth.value < LayoutProfiles.wide.minWidth);
	const suspendedOpen = ref(false);
	const TransferIcon = defineComponent(
		() => () =>
			h('span', { class: 'workspace-transfer-action-icon' }, [
				h(ArrowDownUp, { size: 16 }),
				...(transfers.active.value.length ? [h('small', String(transfers.active.value.length))] : []),
			]),
	);
	watch(
		() => props.view.state.value.mode,
		(mode) => {
			if (mode === 'minimized') transfers.open.value = false;
		},
	);

	const {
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
	} = useWorkspaceSessions({ ...props, hasTransfers: transfers.hasPending, prepareSuspend: layouts.prepareSuspend });

	onScopeDispose(
		props.view.registerActions({
			items: computed(() => [
				...(props.filesOnly || !markedSessions.value.length
					? []
					: [{ id: 'suspended', label: t('sessions'), icon: Pause }]),
				{ id: 'transfers', label: t('transferCenter.title'), icon: TransferIcon },
			]),

			onSelect(id) {
				if (id === 'suspended') suspendedOpen.value = true;
				else transfers.open.value = !transfers.open.value;
			},
		}),
	);

	const createOpen = ref(false);
	const renameTarget = ref<SessionInfo>();
	const renameName = ref('');
	const renaming = ref(false);
	const historyTarget = ref<SessionInfo>();
	const suspendedCloseTitle = computed(() =>
		t(suspendedClose.value?.terminal === 'lost' ? 'suspendedSession.removeRecord' : 'closeSession'),
	);
	const homeConnections = computed(() =>
		props.filesOnly ? savedConnections.value.filter((item) => item.type === 'ssh') : savedConnections.value,
	);
	const addresses = computed(
		() =>
			new Map(
				savedConnections.value.map(({ id, host, port }) => [
					id,
					(host.includes(':') ? '[' + host + ']' : host) + ':' + port,
				]),
			),
	);

	function resumeSuspended(session: SessionInfo) {
		add(session);
		if (active.value === session.id) suspendedOpen.value = false;
	}

	function requestRename(session: SessionInfo) {
		renameTarget.value = session;
		renameName.value = session.name;
	}

	async function saveRename() {
		const target = renameTarget.value;
		const parsed = SessionRenameSchema.safeParse({ name: renameName.value });
		if (!target || !parsed.success || renaming.value) return;
		renaming.value = true;
		try {
			await renameSuspended(target, parsed.data.name);
			renameTarget.value = undefined;
		} catch (cause) {
			report(cause);
		} finally {
			renaming.value = false;
		}
	}

	function openConnection(id: string): void {
		if (homeConnections.value.find((item) => item.id === id)?.type === 'ssh') {
			start(id);
			return;
		}
		try {
			connections.value?.openDesktop(id);
		} catch (cause) {
			report(cause);
		}
	}

	function openCreate(): void {
		if (connections.value) createOpen.value = true;
	}

	function handleCreated(connection: { id: string }, connectNow: boolean): void {
		createOpen.value = false;
		if (connectNow) start(connection.id);
	}

	watch(
		connecting,
		(pending) => {
			if (pending) void preloadTabs().catch(() => undefined);
		},
		{ flush: 'sync' },
	);

	const sessionsOpened = ref(false);
	watch(
		() => tabs.value.length,
		(count) => {
			if (count) sessionsOpened.value = true;
		},
	);

	filesState = new WorkspaceFilesState(
		tabs,
		savedConnections,
		(id) => start(id, false),
		computed(() => connecting.value || !!host.value),
	);
	provide(workspaceFilesStateKey, filesState);
	const attachment = ref<Record<string, AttachmentStatus>>({});
	watch(
		() => new Set(tabs.value.map(({ id }) => id)),
		(ids) => {
			for (const id of Object.keys(attachment.value)) {
				if (!ids.has(id)) delete attachment.value[id];
			}
		},
	);
	let lastSessionId = '';
	watch(active, (id) => {
		if (id !== 'home') lastSessionId = id;
	});
	const tabLabels = computed(() => {
		const counts = new Map<string, number>();
		for (const { connectionId } of tabs.value) counts.set(connectionId, (counts.get(connectionId) ?? 0) + 1);
		const positions = new Map<string, number>();
		return tabs.value.map(({ name, connectionId }) => {
			if (counts.get(connectionId) === 1) return name;
			const position = (positions.get(connectionId) ?? 0) + 1;
			positions.set(connectionId, position);
			return name + ' · ' + position;
		});
	});
	const windowTabs = computed(() => [
		...tabs.value.map((tab, index) => {
			const { key, tone, busy } = sessionTabStatus(tab, attachment.value[tab.id], suspending.value === tab.id);
			return {
				id: tab.id,
				label: tabLabels.value[index],
				icon: props.filesOnly ? FolderOpen : Terminal,
				closable: true,
				status: { tone, busy, label: t('sessionStatus.' + key) },
				menu: props.filesOnly
					? []
					: [
							{
								id: 'suspend',
								label: t(tab.markedForSuspend ? 'unmarkSuspend' : 'suspend'),
								icon: tab.markedForSuspend ? Play : Pause,
								disabled:
									!!suspending.value ||
									!!marking.value ||
									closingWindow.value ||
									tab.state !== 'attached' ||
									!tab.attachmentId ||
									attachment.value[tab.id] !== 'connected' ||
									tab.terminal !== 'running',
							},
						],
			};
		}),
		...(active.value === 'home'
			? [{ id: 'home', label: t('connection'), icon: Home, closable: tabs.value.length > 0 }]
			: []),
	]);
	onScopeDispose(
		props.view.registerTabs({
			items: windowTabs,
			activeId: active,

			addLabel: () => (active.value === 'home' ? '' : t('newSession')),

			onSelect: (id) => {
				active.value = id;
			},

			onClose: (id) => {
				if (id === 'home') {
					const fallback = tabs.value.some((tab) => tab.id === lastSessionId)
						? lastSessionId
						: tabs.value.at(-1)?.id;
					if (fallback) active.value = fallback;
					return;
				}
				return close(id);
			},

			onMenuSelect: (id, action) => {
				if (action === 'suspend') return toggleSuspend(id);
			},

			onAdd: () => {
				active.value = 'home';
			},
		}),
	);
</script>
<template>
	<section class="workspace-app" data-ui-selection="none">
		<WorkspaceHome
			v-show="active === 'home'"
			:connections="homeConnections"
			:files-only="filesOnly"
			:connections-available="!!connections"
			:desktop-available="desktopAvailable"
			:connections-loaded="connectionsLoaded"
			:connections-read-failed="connectionsReadFailed"
			:selected="selected"
			:connecting="connecting"
			:i18n="i18n"
			@connect="openConnection"
			@create="openCreate"
			@manage="manage"
			@retry="retryConnections"
		>
			<template #suspended>
				<section v-if="!filesOnly && suspended.length" class="workspace-suspended" :aria-label="t('sessions')">
					<h3>{{ t('sessions') }}</h3>
					<WorkspaceSuspendedSessions
						:sessions="suspended"
						:addresses="addresses"
						:owned="tabIds"
						:i18n="i18n"
						@resume="resumeSuspended"
						@close="requestCloseSuspended"
						@rename="requestRename"
						@history="historyTarget = $event"
						@export="exportSuspended"
					/>
				</section>
			</template>
		</WorkspaceHome>
		<div v-if="sessionsOpened" v-show="active !== 'home'" class="workspace-sessions">
			<WorkspaceSessionTabs
				:tabs="tabs"
				:active="active"
				:connections="savedConnections"
				:open-file="openFile"
				:ctx="ctx"
				:view="view"
				:i18n="i18n"
				@busy="(id, value) => (busySessions[id] = value)"
				@attachment="(id, value) => (attachment[id] = value)"
			/>
		</div>
	</section>

	<TransferCenter :transfers="transfers" :i18n="i18n" :narrow="narrowTransfers" />
	<WorkspaceConnectionDialog
		v-model:open="createOpen"
		:connections="connections"
		:credentials="credentials"
		:view="view"
		:i18n="i18n"
		:report="report"
		@created="handleCreated"
	/>
	<UiDialog v-model:open="suspendedOpen" :title="t('sessions')" :close-label="t('cancel')" size="lg">
		<WorkspaceSuspendedSessions
			:sessions="markedSessions"
			:addresses="addresses"
			:owned="tabIds"
			:i18n="i18n"
			@resume="resumeSuspended"
			@close="requestCloseSuspended"
			@rename="requestRename"
			@history="historyTarget = $event"
			@export="exportSuspended"
		/>
	</UiDialog>
	<UiDialog
		:open="!!renameTarget"
		:title="t('suspendedSession.rename')"
		:close-label="t('cancel')"
		:close-disabled="renaming"
		@update:open="(value) => !value && !renaming && (renameTarget = undefined)"
	>
		<UiField :label="t('suspendedSession.name')" v-slot="field">
			<UiInput
				v-model="renameName"
				:id="field.id"
				:maxlength="160"
				:disabled="renaming"
				@keydown.enter.prevent="saveRename"
			/>
		</UiField>
		<template #footer>
			<UiButton :disabled="renaming" @click="renameTarget = undefined">{{ t('cancel') }}</UiButton>
			<UiButton tone="primary" :disabled="!renameName.trim()" :loading="renaming" @click="saveRename">{{
				t('save')
			}}</UiButton>
		</template>
	</UiDialog>
	<WorkspaceRetainedOutput
		v-if="historyTarget?.outputLogId"
		:id="historyTarget.id"
		:log-id="historyTarget.outputLogId"
		:name="historyTarget.name"
		:ctx="ctx"
		:signal="view.signal"
		:i18n="i18n"
		@close="historyTarget = undefined"
	/>
	<UiDialog
		:open="!!suspendedClose"
		:title="suspendedCloseTitle"
		:description="
			t(suspendedClose?.terminal === 'lost' ? 'suspendedSession.removeHint' : 'closeSuspendedHint', {
				name: suspendedClose?.name ?? '',
			})
		"
		:close-label="t('cancel')"
		:close-disabled="removingSuspended"
		@update:open="(value) => !value && cancelCloseSuspended()"
	>
		<template #footer>
			<UiButton :disabled="removingSuspended" @click="cancelCloseSuspended">{{ t('cancel') }}</UiButton>
			<UiButton tone="danger" :loading="removingSuspended" @click="confirmCloseSuspended">{{
				suspendedCloseTitle
			}}</UiButton>
		</template>
	</UiDialog>

	<UiDialog
		:open="confirmOpen"
		:title="t('stopTransfers')"
		:description="t('stopTransfersHint')"
		:close-label="t('cancel')"
		@update:open="
			(value) => {
				if (!value) answer(false);
			}
		"
	>
		<template #footer
			><UiButton @click="answer(false)">{{ t('cancel') }}</UiButton
			><UiButton tone="danger" @click="answer(true)">{{ t('continue') }}</UiButton></template
		>
	</UiDialog>
	<WorkspaceHostTrust :host="host" :busy="connecting" :i18n="i18n" @confirm="confirmHost" @cancel="cancelHost" />
</template>
