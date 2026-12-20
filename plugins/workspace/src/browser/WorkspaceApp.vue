<script setup lang="ts">
	import { keyboardOpenKey, type NavigationItem } from './presentation/presentation-types';
	import { useEventListener } from '@vueuse/core';
	import { Pause, Play, ArrowDownUp, History } from '@lucide/vue';
	import { UiButton, UiDialog, UiField, UiInput } from 'nexus-terminal/browser/ui';
	import { PluginStatus, type PluginContextApi } from 'nexus-terminal/browser';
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

	import { workspaceSessionTabsKey } from './workspace-session-tabs-key';
	import WorkspaceHome from './connections/ConnectionDirectory.vue';
	import WorkspaceHostTrust from './connections/SshHostTrust.vue';
	import WorkspaceConnectionDialog from './connections/CreateSshConnection.vue';
	import { useWorkspaceServices } from './workspace-services.js';
	import { suspendedActions, suspendedSessionRows } from './suspended-session-rows';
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
	const compact = computed(() => props.view.state.value.compact);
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
	} = useWorkspaceSessions({
		...props,

		hasPendingFiles: (id) => fileWindow.value?.hasPendingOperations(id) ?? false,

		prepareFileClose: (id, attempt) => fileWindow.value?.prepareClose(id, attempt) ?? true,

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
					if (fileWindow.value !== bound) return;
					fileWindow.value = undefined;
					// Losing the file service must never confirm a pending terminal close.
					answer(false);
				},
				{ once: true },
			);
		}),
	);

	const createOpen = ref(false);
	const renameTarget = ref<SessionInfo>();
	const renameName = ref('');
	const renaming = ref(false);
	const historyTarget = ref<SessionInfo>();
	const { network } = useWorkspaceServices();
	const markedRows = computed(() => suspendedSessionRows(markedSessions.value, network.formatEndpoint));
	const suspendedRows = computed(() => {
		const ids = new Set(suspended.value.map(({ id }) => id));
		return markedRows.value.filter(({ session }) => ids.has(session.id));
	});
	const closeActions = computed(() => suspendedClose.value && suspendedActions(suspendedClose.value, false));
	const suspendedCloseTitle = computed(() => (closeActions.value ? t(closeActions.value.closeLabel) : ''));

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
		if (width) void layouts.load(resolveLayoutProfile(width, window.innerHeight));
		preloadSessionTabs();
	}

	watch(
		() =>
			active.value === 'home' &&
			props.view.state.value.focused &&
			props.ctx.app.lifecycle.state.value.online &&
			props.ctx.app.lifecycle.state.value.foreground &&
			(suspended.value.some(({ terminal }) => terminal === 'running') ||
				savedConnections.value.some(({ credentialTarget }) => !credentialTarget)),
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
	watch(
		tabIds,
		(ids, previous) => {
			for (const id of previous) {
				if (ids.has(id)) continue;
				void fileWindow.value?.closeSession(id);
				delete attachment.value[id];
			}
		},
		{ flush: 'sync' },
	);

	function suspendAction(tab: SessionInfo) {
		return {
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
		};
	}

	const windowTools = computed<NavigationItem[]>(() => {
		const items: NavigationItem[] = [];
		if (fileWindow.value)
			items.push({
				id: 'transfers',
				label: t('transfers'),
				icon: TransferIcon,
				active: fileWindow.value.transfersOpen.value,

				run: () => fileWindow.value?.toggleTransfers(),
			});
		if (markedSessions.value.length)
			items.push({
				id: 'suspended',
				label: t('sessions'),
				icon: History,

				run() {
					suspendedOpen.value = true;
				},
			});
		return items;
	});
	const keyboardOpen = ref(false);
	let layoutWidth = window.innerWidth;
	let layoutHeight = window.innerHeight;

	function updateKeyboard() {
		const viewport = window.visualViewport;
		// Chrome's resizes-content also shrinks innerHeight. Keep the height
		// before text input, discarding it on rotation or a change of width.
		const typing =
			navigator.maxTouchPoints > 0 &&
			document.activeElement?.matches('input, textarea, [contenteditable="true"]');
		if (layoutWidth !== window.innerWidth || !typing || window.innerHeight > layoutHeight) {
			layoutWidth = window.innerWidth;
			layoutHeight = window.innerHeight;
		}
		const visible = viewport ? viewport.height * viewport.scale : window.innerHeight;
		keyboardOpen.value = layoutHeight - visible > 96;
	}

	useEventListener(window.visualViewport, 'resize', updateKeyboard);
	useEventListener(window, ['resize', 'focusin'], updateKeyboard);
	updateKeyboard();
	provide(keyboardOpenKey, keyboardOpen);
	onScopeDispose(
		props.view.registerActions({
			items: () => windowTools.value,

			onSelect(id) {
				windowTools.value.find((item) => item.id === id)?.run?.();
			},
		}),
	);

	const windowTabs = computed(() => {
		if (!tabs.value.length) return [];
		return [
			...tabs.value.map((tab, index) => {
				const { key, tone, busy } = sessionTabStatus(
					tab,
					attachment.value[tab.id],
					suspending.value === tab.id,
				);
				return {
					id: tab.id,
					label: tabLabels.value[index],
					closable: true,
					status: { tone, busy, label: t('sessionStatus.' + key) },
					menu: [suspendAction(tab)],
				};
			}),
			...(active.value === 'home' ? [{ id: 'home', label: t('connection'), closable: true }] : []),
		];
	});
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
					selectRecent();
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
			:connections-starting="!ctx.signal.aborted && ctx.self.status === PluginStatus.Starting"
			:offline="!ctx.app.lifecycle.state.value.online"
			:selected="editing?.target ?? selected"
			:connecting="!!editing || connecting"
			:i18n="i18n"
			@connect="start"
			@test="start($event, true)"
			@cancel="cancelConnect"
			@create="openCreate"
		>
			<template #suspended>
				<section v-if="suspended.length" class="workspace-suspended" :aria-label="t('sessions')">
					<div class="workspace-suspended__heading">
						<h3>{{ t('sessions') }}</h3>
						<span class="ui-count">{{ i18n.n(suspended.length) }}</span>
					</div>
					<WorkspaceSuspendedSessions
						:rows="suspendedRows"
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
				:connections="connections"
				:tabs="tabs"
				:active="active"
				:ctx="ctx"
				:view="view"
				:i18n="i18n"
				@attached="confirmAttachment"
				@attachment="(id, value) => (attachment[id] = value)"
			/>
		</div>
	</section>

	<component
		v-if="connections && editing"
		:is="connections.editor"
		:key="editing.id"
		:connection-id="editing.id"
		:view="view"
		:signal="editing.signal"
		@finish="finishEditor"
	/>
	<component v-if="fileWindow" :is="fileWindow.transferCenter" :narrow="compact" />
	<WorkspaceConnectionDialog
		v-if="credentials"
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
			:rows="markedRows"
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
		:close-label="t('close')"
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
			t(closeActions?.closeHint ?? 'closeSuspendedHint', {
				name: suspendedClose?.actionName ?? '',
			})
		"
		:close-label="t('close')"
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
		:close-label="t('close')"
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
	<WorkspaceHostTrust
		:testing="testing"
		:host="host"
		:busy="connecting"
		:i18n="i18n"
		@confirm="confirmHost"
		@cancel="cancelConnect"
	/>
</template>
