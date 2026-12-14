<script setup lang="ts">
	import { computed, defineAsyncComponent, onScopeDispose, provide, ref, shallowRef, watch } from 'vue';
	import { credentialTarget } from '../../../../shared/browser/connections/credential-target.js';
	import { ArrowDownUp } from '@lucide/vue';
	import { UiButton, UiDialog, UiTransition } from 'nexus-terminal/browser/ui';
	import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
	import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
	import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
	import { readWithRetry } from '../../../../shared/browser/async/read-with-retry.mjs';
	import { FileClient } from './file-client.js';
	import { WorkspaceModuleError } from '../../../../shared/browser/workspace/workspace-error.js';
	import { workspaceUuid } from './workspace-uuid.js';
	import type { FileManagerI18n } from './file-manager-i18n.js';
	import { fileNavigationKey } from './file-navigation.js';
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
	const editing = shallowRef<{ id: string; target: string; owner: string; signal: AbortSignal }>();
	const credentialLifetime = new AbortController();
	onScopeDispose(() => credentialLifetime.abort());
	const client = new FileClient(props.context, props.view.signal);
	const { report } = client;
	const active = ref('home');
	const compact = computed(() => props.view.state.value.compact);

	function newSession() {
		active.value = 'home';
	}

	provide(fileNavigationKey, {
		retry(ownerId) {
			const entry = files.get(ownerId);
			if (entry?.state === 'disconnected') connect(entry.connectionId, ownerId);
		},
	});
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

	function missingCredential(connection: Connection) {
		const api = props.credentials;
		return credentialTarget(connection, saved.value, api?.loaded.value ? api.items.value : undefined);
	}

	function finishEditor(result?: Connection) {
		const request = editing.value;
		editing.value = undefined;
		if (
			!request ||
			active.value !== request.owner ||
			request.signal.aborted ||
			result?.id !== request.id ||
			!result.credentialId
		)
			return;
		const target = saved.value.find((connection) => connection.id === request.target);
		if (!target || missingCredential(target) === request.id) return;
		connect(target.id, request.owner);
	}

	function connect(connectionId: string, owner = 'home'): void {
		if (editing.value || props.view.signal.aborted || active.value !== owner) return;
		const retry = owner !== 'home' ? files.get(owner) : undefined;
		if (owner === 'home' ? !!pending.value : retry?.state !== 'disconnected' || retry.connectionId !== connectionId)
			return;
		const profile = saved.value.find(({ id }) => id === connectionId);
		if (!profile) {
			if (retry) void files.retry(owner);
			else report(new WorkspaceModuleError('WORKSPACE_CONNECTION_REQUIRED'));
			return;
		}
		const missing = missingCredential(profile);
		if (missing) {
			editing.value = {
				id: missing,
				target: connectionId,
				owner,
				signal: AbortSignal.any([retry?.signal ?? props.view.signal, credentialLifetime.signal]),
			};
			return;
		}
		if (retry) {
			void files.retry(owner);
			return;
		}
		const id = workspaceUuid();
		pending.value = { id, connectionId, label: profile.name };
		files.openFileSession(id, connectionId);
	}

	function cancelOpening(): void {
		editing.value = undefined;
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
		if (position < 0 || !files.prepareClose(id, props.view.signal)) return;
		tabs.value.splice(position, 1);
		if (active.value === id) active.value = tabs.value[position]?.id ?? tabs.value.at(-1)?.id ?? 'home';
		void files.closeSession(id);
	}

	watch([active, saved, () => props.connections], ([tab, items, api], [, , previous]) => {
		const request = editing.value;
		if (request && (api !== previous || tab !== request.owner || !items.some((item) => item.id === request.target)))
			editing.value = undefined;
	});
	watch(
		() => props.credentials,
		(api, _, cleanup) => {
			if (!api || api.loaded.value) return;
			const controller = new AbortController();
			cleanup(() => controller.abort());
			const signal = AbortSignal.any([controller.signal, props.view.signal]);
			// A missing directory does not establish that a saved credential is invalid.
			void api.refresh(signal).catch(() => undefined);
		},
		{ immediate: true },
	);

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

			onAdd: newSession,
		}),
		props.view.registerActions({
			items: computed(() => [{ id: 'transfers', label: t('transferCenter.title'), icon: ArrowDownUp }]),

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
	<section class="file-manager-app" data-ui-selection="none">
		<div v-show="active === 'home'" class="file-manager-home">
			<UiTransition preset="fade">
				<ConnectionDirectory
					:connections="saved"
					:connections-available="!!connections"
					:connections-loaded="connections?.loaded.value ?? false"
					:connections-read-failed="failed"
					:connections-starting="!context.signal.aborted && context.self.backend?.runtime === 'starting'"
					:offline="!context.app.lifecycle.state.value.online"
					:connecting="!!editing || opening?.state === 'opening'"
					:selected="editing?.target ?? pending?.connectionId ?? ''"
					:i18n="i18n"
					files-only
					@connect="connect($event)"
					@cancel="cancelOpening"
					@create="createOpen = true"
				/>
			</UiTransition>
		</div>
		<div v-show="active !== 'home'" class="file-manager-sessions">
			<div v-for="tab in tabs" v-show="active === tab.id" :key="tab.id" class="file-manager-tab">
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
	<component
		v-if="connections && editing"
		:is="connections.editor"
		:key="editing.id"
		:connection-id="editing.id"
		:view="view"
		:signal="editing.signal"
		@finish="finishEditor"
	/>
	<component :is="files.transferCenter" :narrow="compact" />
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
	.file-manager-app {
		display: grid;
		grid-template: minmax(0, 1fr) auto / minmax(0, 1fr);
		height: 100%;
		min-height: 0;
		overflow: hidden;
		color: var(--ui-text);
		container-type: inline-size;
	}
	.file-manager-home,
	.file-manager-sessions {
		grid-area: 1 / 1;
		display: flex;
		min-width: 0;
		min-height: 0;
	}
	.file-manager-sessions,
	.file-manager-tab {
		flex-direction: column;
	}
	.file-manager-tab {
		position: relative;
		display: flex;
		flex: 1;
		min-width: 0;
		min-height: 0;
	}
</style>
