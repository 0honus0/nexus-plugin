<script setup lang="ts">
	import { computed, onScopeDispose, ref, watch } from 'vue';
	import { useWindowSize } from '@vueuse/core';
	import { ArrowDownUp, FolderOpen, Home } from '@lucide/vue';
	import { UiButton, UiDialog } from 'nexus-terminal/browser/ui';
	import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
	import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
	import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
	import ConnectionDirectory from '../../../../shared/browser/connections/ConnectionDirectory.vue';
	import CreateSshConnection from '../../../../shared/browser/connections/CreateSshConnection.vue';
	import { WorkspaceClient } from './workspace-client.js';
	import { workspaceUuid } from './workspace-uuid.js';
	import type { FileManagerI18n } from './file-manager-i18n.js';
	import type { FileManagerApi } from './file-manager-api.js';

	const props = defineProps<{
		context: PluginContextApi;
		view: PluginWindowApi;
		i18n: FileManagerI18n;
		connections?: ConnectionsClientApi;
		credentials?: CredentialsClientApi;
		api: FileManagerApi;
	}>();
	const files = props.api.bindWindow(props.view);
	const { t } = props.i18n;
	const { width } = useWindowSize();
	const client = new WorkspaceClient(props.context, props.view.signal);
	const { report } = client;
	const active = ref('home');
	const createOpen = ref(false);
	const failed = ref(false);
	const tabs = ref<{ id: string; label: string }[]>([]);
	const confirmOpen = ref(false);
	const panelBusy = new Set<string>();
	let answerClose: ((accepted: boolean) => void) | undefined;
	let lastTab = '';
	const saved = computed(
		() => props.connections?.catalog.value.connections.filter(({ type }) => type === 'ssh') ?? [],
	);
	const items = computed(() => [
		...tabs.value.map(({ id, label }) => ({ id, label, icon: FolderOpen, closable: true })),
		...(active.value === 'home'
			? [{ id: 'home', label: t('connection'), icon: Home, closable: tabs.value.length > 0 }]
			: []),
	]);

	async function refresh(): Promise<void> {
		failed.value = false;
		try {
			await props.connections?.refresh(props.view.signal);
		} catch (cause) {
			if (props.view.signal.aborted) return;
			failed.value = true;
			report(cause);
		}
	}

	function connect(connectionId: string): void {
		const profile = saved.value.find(({ id }) => id === connectionId);
		if (!profile) return;
		if (!profile.credentialId) {
			void props.connections
				?.openEditor({ connectionId, reason: 'credential-required' }, props.view.signal)
				.catch(report);
			return;
		}
		const id = workspaceUuid();
		tabs.value.push({ id, label: profile.name });
		files.openSession(id, connectionId);
		active.value = lastTab = id;
	}

	function created(connection: Connection, connectNow: boolean): void {
		createOpen.value = false;
		if (connectNow) connect(connection.id);
	}

	function confirmClose(id?: string): Promise<boolean> {
		if (!files.hasTransfers(id) && (id ? !panelBusy.has(id) : !panelBusy.size)) return Promise.resolve(true);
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
		panelBusy.delete(id);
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
		(newValue) => {
			if (newValue && !newValue.loaded.value) void refresh();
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
	<section class="workspace-app file-manager-app" data-ui-selection="none">
		<ConnectionDirectory
			v-show="active === 'home'"
			:connections="saved"
			:connections-available="!!connections"
			:desktop-available="false"
			:connections-loaded="connections?.loaded.value ?? false"
			:connections-read-failed="failed"
			:connecting="false"
			selected=""
			:i18n="i18n"
			files-only
			@connect="connect($event)"
			@create="createOpen = true"
			@manage="connections?.openManager()"
			@retry="refresh"
		/>
		<div v-show="active !== 'home'" class="workspace-sessions">
			<div
				v-for="tab in tabs"
				v-show="active === tab.id"
				:key="tab.id"
				class="workspace-tab-panel workspace-files-session"
			>
				<component
					:is="files.panel"
					:owner-id="tab.id"
					:active="active === tab.id"
					files-only
					@busy="(value: boolean) => (value ? panelBusy.add(tab.id) : panelBusy.delete(tab.id))"
				/>
			</div>
		</div>
	</section>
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
		:close-label="t('cancel')"
		@update:open="!$event && answer(false)"
	>
		<template #footer>
			<UiButton @click="answer(false)">{{ t('cancel') }}</UiButton>
			<UiButton tone="danger" @click="answer(true)">{{ t('continue') }}</UiButton>
		</template>
	</UiDialog>
</template>
