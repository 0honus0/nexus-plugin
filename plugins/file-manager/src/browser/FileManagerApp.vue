<script setup lang="ts">
	import { computed, defineAsyncComponent, onScopeDispose, ref, shallowRef, watch } from 'vue';
	import { useWindowSize } from '@vueuse/core';
	import { ArrowDownUp } from '@lucide/vue';
	import { UiButton, UiDialog, UiTransition } from 'nexus-terminal/browser/ui';
	import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
	import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
	import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
	import { readWithRetry } from '../../../../shared/browser/async/read-with-retry.mjs';
	import { WorkspaceClient } from './workspace-client.js';
	import { WorkspaceModuleError } from '../../../../shared/browser/workspace/workspace-error.js';
	import { workspaceUuid } from './workspace-uuid.js';
	import type { FileManagerI18n } from './file-manager-i18n.js';
	import type { FileManagerWindow } from './file-manager-window.js';
	import { fileManagerTitle } from './messages.js';

	const ConnectionDirectory = defineAsyncComponent(
		() => import('../../../../shared/browser/connections/ConnectionDirectory.vue'),
	);
	const CreateSshConnection = defineAsyncComponent(
		() => import('../../../../shared/browser/connections/CreateSshConnection.vue'),
	);
	const SshHostTrust = defineAsyncComponent(() => import('../../../../shared/browser/connections/SshHostTrust.vue'));

	const props = defineProps<{
		context: PluginContextApi;
		view: PluginWindowApi;
		i18n: FileManagerI18n;
		connections?: ConnectionsClientApi;
		credentials?: CredentialsClientApi;
		files: FileManagerWindow;
	}>();
	const { files } = props;
	const { t } = props.i18n;
	const { width } = useWindowSize();
	const client = new WorkspaceClient(props.context, props.view.signal);
	const { report } = client;
	const active = ref('home');
	const createOpen = ref(false);
	const failed = ref(false);
	const tabs = ref<{ id: string; label: string }[]>([]);
	const pending = shallowRef<{ id: string; connectionId: string; label: string }>();
	const opening = computed(() => pending.value && files.get(pending.value.id));
	const confirmOpen = ref(false);
	let answerClose: ((accepted: boolean) => void) | undefined;
	let lastTab = '';
	const saved = computed(
		() => props.connections?.catalog.value.connections.filter(({ type }) => type === 'ssh') ?? [],
	);
	const items = computed(() => [
		...tabs.value.map(({ id, label }) => ({ id, label, closable: true })),
		...(active.value === 'home'
			? [{ id: 'home', label: fileManagerTitle(props.i18n.language.value), closable: tabs.value.length > 0 }]
			: []),
	]);

	function connect(connectionId: string): void {
		if (pending.value) return;
		const profile = saved.value.find(({ id }) => id === connectionId);
		if (!profile) return;
		if (!profile.credentialId) {
			report(new WorkspaceModuleError('WORKSPACE_CREDENTIAL_REQUIRED'));
			return;
		}
		const id = workspaceUuid();
		pending.value = { id, connectionId, label: profile.name };
		files.openSession(id, connectionId);
	}

	function cancelOpening(): void {
		const attempt = pending.value;
		if (!attempt) return;
		pending.value = undefined;
		void files.closeSession(attempt.id);
	}

	watch(
		() => opening.value?.state,
		(state) => {
			if (state === 'disconnected') {
				if (opening.value?.session) report(new WorkspaceModuleError('WORKSPACE_SESSION_DISCONNECTED'));
				cancelOpening();
				return;
			}
			if (state !== 'connected' || !pending.value) return;
			const { id, label } = pending.value;
			pending.value = undefined;
			tabs.value.push({ id, label });
			if (active.value === 'home') active.value = lastTab = id;
		},
	);

	function created(connection: Connection, connectNow: boolean): void {
		createOpen.value = false;
		if (connectNow) connect(connection.id);
	}

	function confirmClose(id?: string): Promise<boolean> {
		if (!files.hasPendingOperations(id)) return Promise.resolve(true);
		if (answerClose) return Promise.resolve(false);
		confirmOpen.value = true;
		return new Promise((resolve) => (answerClose = resolve));
	}

	function answer(value: boolean): void {
		confirmOpen.value = false;
		answerClose?.(value);
		answerClose = undefined;
	}

	async function close(id: string): Promise<void> {
		if (id === 'home') {
			active.value = tabs.value.find((tab) => tab.id === lastTab)?.id ?? tabs.value.at(-1)?.id ?? 'home';
			return;
		}
		if (!(await confirmClose(id)) || props.view.signal.aborted) return;
		const position = tabs.value.findIndex((tab) => tab.id === id);
		if (position < 0) return;
		tabs.value.splice(position, 1);
		if (active.value === id) active.value = tabs.value[position]?.id ?? tabs.value.at(-1)?.id ?? 'home';
		void files.closeSession(id);
	}

	const stops = [
		props.view.registerTabs({
			items,
			activeId: active,

			addLabel: () => (active.value === 'home' ? '' : t('newSession')),

			onSelect(id) {
				active.value = id;
				if (id !== 'home') lastTab = id;
			},

			onClose: close,

			onAdd() {
				active.value = 'home';
			},
		}),
		props.view.registerActions({
			items: [{ id: 'transfers', label: t('transferCenter.title'), icon: ArrowDownUp }],

			onSelect() {
				files.toggleTransfers();
			},
		}),
		props.view.onBeforeClose(async (event) => {
			if (!(await confirmClose())) event.preventDefault();
		}),
	];
	onScopeDispose(() => {
		answer(false);
		for (const stop of stops) stop();
	});
	watch(
		() => props.connections,
		(api, _previous, onCleanup) => {
			failed.value = false;
			if (!api || api.loaded.value) return;
			const controller = new AbortController();
			onCleanup(() => controller.abort());
			const signal = AbortSignal.any([props.view.signal, controller.signal]);
			void readWithRetry(props.context.app.log, signal, 'WORKSPACE_CONNECTIONS_READ_FAILED', async () => {
				failed.value = false;
				try {
					await api.refresh(signal);
				} catch (cause) {
					if (!signal.aborted) failed.value = true;
					throw cause;
				}
			});
		},
		{ immediate: true },
	);
	watch(
		() => props.view.state.value.mode,
		(mode) => {
			if (mode === 'minimized') files.hideTransfers();
		},
	);
</script>

<template>
	<section class="workspace-app workspace-connection-view file-manager-app" data-ui-selection="none">
		<div v-show="active === 'home'" class="file-manager-home">
			<UiTransition preset="fade">
				<ConnectionDirectory
					:connections="saved"
					:connections-available="!!connections"
					:connections-loaded="connections?.loaded.value ?? false"
					:connections-read-failed="failed"
					:connections-starting="!context.signal.aborted && context.self.backend?.runtime === 'starting'"
					:offline="!context.app.lifecycle.state.value.online"
					:connecting="opening?.state === 'opening'"
					:selected="pending?.connectionId ?? ''"
					:i18n="i18n"
					files-only
					@connect="connect($event)"
					@cancel="cancelOpening"
					@create="createOpen = true"
				/>
			</UiTransition>
		</div>
		<div v-show="active !== 'home'" class="workspace-sessions">
			<div
				v-for="tab in tabs"
				v-show="active === tab.id"
				:key="tab.id"
				class="workspace-tab-panel workspace-files-session"
			>
				<component :is="files.panel" :owner-id="tab.id" :active="active === tab.id" files-only />
			</div>
		</div>
	</section>
	<SshHostTrust
		:host="opening?.host"
		:busy="opening?.state === 'opening'"
		:i18n="i18n"
		@confirm="pending && files.confirm(pending.id)"
		@cancel="cancelOpening"
	/>
	<component :is="files.transferCenter" :narrow="width < 800" />
	<CreateSshConnection
		v-model:open="createOpen"
		:connections="connections"
		:credentials="credentials"
		:view="view"
		:i18n="i18n"
		:report="report"
		@created="created"
	/>
	<UiDialog
		:open="confirmOpen"
		:title="t('stopTransfers')"
		:description="t('stopTransfersHint')"
		:close-label="t('close')"
		@update:open="!$event && answer(false)"
	>
		<template #footer>
			<UiButton @click="answer(false)">{{ t('cancel') }}</UiButton>
			<UiButton tone="danger" @click="answer(true)">{{ t('continue') }}</UiButton>
		</template>
	</UiDialog>
</template>

<style scoped>
	.file-manager-home {
		display: flex;
		flex: 1;
		grid-area: 1 / 1;
		min-width: 0;
		min-height: 0;
	}
</style>
