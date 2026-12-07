<script setup lang="ts">
	import { useWindowSize } from '@vueuse/core';
	import { Terminal, Home, Pause, Play, ArrowDownUp } from '@lucide/vue';
	import { UiButton, UiDialog, UiField, UiInput } from 'nexus-terminal/browser/ui';
	import type { PluginContextApi } from 'nexus-terminal/browser';
	import type { PluginWindowProps } from 'nexus-terminal/browser';
	import type { WorkspaceI18n } from './workspace-i18n';
	import type { FileManagerWindowApi } from '@nexus-terminal/file-manager/file-manager-api';
	import { workspaceFileWindowKey } from './workspace-file-window.js';
	import {
		computed,
		inject,
		onScopeDispose,
		provide,
		defineComponent,
		h,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { LayoutProfiles } from '../shared/layout-types.js';
	import { workspaceSessionTabsKey } from './workspace-session-tabs-key';
	import WorkspaceHome from '../../../../shared/browser/connections/ConnectionDirectory.vue';
	import WorkspaceHostTrust from '../../../../shared/browser/connections/SshHostTrust.vue';
	import WorkspaceConnectionDialog from '../../../../shared/browser/connections/CreateSshConnection.vue';
	import WorkspaceSuspendedSessions from './WorkspaceSuspendedSessions.vue';
	import WorkspaceRetainedOutput from './WorkspaceRetainedOutput.vue';
	import { useWorkspaceSessions } from './use-workspace-sessions';
	import { sessionTabStatus, type AttachmentStatus } from './session-tab-status';
	import { workspaceLayoutStateKey } from './presentation/workspace-layout-state';
	import { resolveLayoutProfile } from './layout-profile.js';
	import { SessionRenameSchema, type SessionInfo } from '../shared/workspace-types';
	const props = defineProps<
		PluginWindowProps & {
			ctx: PluginContextApi;
			i18n: WorkspaceI18n;
		}
	>();
	const { t } = props.i18n;
	const layouts = inject(workspaceLayoutStateKey)!;
	onScopeDispose(layouts.saveInBackground);
	const root = useTemplateRef<HTMLElement>('root');
	const { component: WorkspaceSessionTabs, preload: preloadTabs } = inject(workspaceSessionTabsKey)!;
	const fileWindow = shallowRef<FileManagerWindowApi>();
	provide(workspaceFileWindowKey, fileWindow);
	const { width: viewportWidth } = useWindowSize();
	const narrowTransfers = computed(() => viewportWidth.value < LayoutProfiles.wide.minWidth);
	const suspendedOpen = ref(false);
	const TransferIcon = defineComponent(
		() => () =>
			h('span', { class: 'workspace-transfer-action-icon' }, [
				h(ArrowDownUp, { size: 16 }),
				...(fileWindow.value?.activeTransfers.value
					? [h('small', String(fileWindow.value.activeTransfers.value))]
					: []),
			]),
	);
	watch(
		() => props.view.state.value.mode,
		(mode) => {
			if (mode === 'minimized') fileWindow.value?.hideTransfers();
		},
	);

	const {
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
	} = useWorkspaceSessions({
		...props,

		hasPendingFiles: (id) => fileWindow.value?.hasPendingOperations(id) ?? false,

		prepareSuspend: layouts.prepareSuspend,
	});

	onScopeDispose(
		props.ctx.use({ files: ['@nexus-terminal/file-manager', 'files'] }, (scope) => {
			if (props.view.signal.aborted) return;
			const bound = scope.plugin.files.bindWindow(props.view, scope);
			fileWindow.value = bound;
			scope.signal.addEventListener(
				'abort',
				() => {
					if (fileWindow.value === bound) fileWindow.value = undefined;
				},
				{ once: true },
			);
		}),
	);

	onScopeDispose(
		props.view.registerActions({
			items: computed(() => [
				...(!markedSessions.value.length ? [] : [{ id: 'suspended', label: t('sessions'), icon: Pause }]),
				{ id: 'transfers', label: t('transfers'), icon: TransferIcon },
			]),

			onSelect(id) {
				if (id === 'suspended') suspendedOpen.value = true;
				else fileWindow.value?.toggleTransfers();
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
		if (active.value !== session.id) return;
		suspendedOpen.value = false;
		prepareSession();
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

	function openCreate(): void {
		if (connections.value) createOpen.value = true;
	}

	function handleCreated(connection: { id: string }, connectNow: boolean): void {
		createOpen.value = false;
		if (connectNow) start(connection.id);
	}

	function preloadSessionTabs(): void {
		if (!props.view.signal.aborted) void preloadTabs().catch(() => undefined);
	}

	function prepareSession(): void {
		const width = root.value?.clientWidth;
		if (width) void layouts.load(resolveLayoutProfile(width));
		preloadSessionTabs();
	}

	watch(
		() =>
			active.value === 'home' &&
			props.view.state.value.focused &&
			props.ctx.app.lifecycle.state.value.online &&
			props.ctx.app.lifecycle.state.value.foreground &&
			(suspended.value.some(({ terminal }) => terminal === 'running') ||
				savedConnections.value.some(({ credentialId }) => !!credentialId)),
		(available, _, onCleanup) => {
			if (!available) return;
			if (typeof window.requestIdleCallback === 'function') {
				const id = window.requestIdleCallback(preloadSessionTabs);
				onCleanup(() => window.cancelIdleCallback(id));
			} else {
				const id = window.setTimeout(preloadSessionTabs, 0);
				onCleanup(() => window.clearTimeout(id));
			}
		},
		{ immediate: true, flush: 'post' },
	);
	watch(connecting, (pending) => pending && prepareSession(), { flush: 'sync' });

	const sessionsOpened = ref(false);
	watch(
		() => tabs.value.length,
		(count) => {
			if (count) sessionsOpened.value = true;
		},
	);

	const attachment = ref<Record<string, AttachmentStatus>>({});
	watch([fileWindow, tabIds], ([files, ids], [previousFiles, previousIds]) => {
		for (const id of previousIds) if (!ids.has(id)) void previousFiles?.closeSession(id);
		for (const id of Object.keys(attachment.value)) {
			if (!ids.has(id)) delete attachment.value[id];
		}
		if (!files) return;
		for (const { id, connectionId } of tabs.value) {
			if (files !== previousFiles || !previousIds.has(id)) files.openSession(id, connectionId);
		}
	});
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
				icon: Terminal,
				closable: true,
				status: { tone, busy, label: t('sessionStatus.' + key) },
				menu: [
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
	<section ref="root" class="workspace-app workspace-connection-view" data-ui-selection="none">
		<WorkspaceHome
			v-show="active === 'home'"
			:connections="savedConnections"
			:connections-available="!!connections"
			:connections-loaded="connectionsLoaded"
			:connections-read-failed="connectionsReadFailed"
			:connections-starting="!ctx.signal.aborted && ctx.self.backend?.runtime === 'starting'"
			:offline="!ctx.app.lifecycle.state.value.online"
			:selected="selected"
			:connecting="connecting"
			:i18n="i18n"
			@connect="start"
			@cancel="cancelConnect"
			@create="openCreate"
		>
			<template #suspended>
				<section v-if="suspended.length" class="workspace-suspended" :aria-label="t('sessions')">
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
				:ctx="ctx"
				:view="view"
				:i18n="i18n"
				@attachment="(id, value) => (attachment[id] = value)"
			/>
		</div>
	</section>

	<component v-if="fileWindow" :is="fileWindow.transferCenter" :narrow="narrowTransfers" />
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
	<WorkspaceHostTrust :host="host" :busy="connecting" :i18n="i18n" @confirm="confirmHost" @cancel="cancelConnect" />
</template>
