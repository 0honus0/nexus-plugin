<script setup lang="ts">
	import { computed, onScopeDispose, ref, watch } from 'vue';
	import { useClipboard } from '@vueuse/core';
	import { ChevronDown, Copy, Folder, LoaderCircle, Trash2 } from '@lucide/vue';
	import { useFilter } from 'reka-ui';
	import { useFileManagerServices } from '../file-manager-services.js';
	import { UiButton, UiContextMenu } from 'nexus-terminal/browser/ui';
	import type { PluginContextApi } from 'nexus-terminal/browser';
	import { WorkspacePathHistorySchema } from '../../shared/workspace-path-history-types';
	import { FileClient } from '../file-client';
	import type { FileManagerI18n } from '../file-manager-i18n';

	const props = defineProps<{
		ctx: PluginContextApi;
		signal: AbortSignal;
		i18n: FileManagerI18n;
		path: string;
		loaded: boolean;
		enabled: boolean;
		navigate(path: string): Promise<string | undefined>;
	}>();
	const { t } = props.i18n;
	const UiCombobox = useFileManagerServices().ui.getUiCombobox();
	const { copy } = useClipboard({ legacy: true });
	const client = new FileClient(props.ctx, props.ctx.signal);
	const draft = ref(props.path);
	const open = ref(false);
	const pathInput = ref<InstanceType<typeof UiCombobox>>();
	const history = ref<string[]>([]);
	const loading = ref(false);
	const failed = ref(false);
	const contextPath = ref<string>();
	let restoringHistoryFocus = false;
	let read: AbortController | undefined;
	let writes = Promise.resolve();

	const { contains } = useFilter({ sensitivity: 'accent' });
	const choices = computed(() => {
		const typed = draft.value;
		const query = typed.trim();
		const paths =
			!query || typed === props.path
				? history.value
				: [typed, ...history.value.filter((path) => path !== typed && contains(path, query))];
		return paths.map((path) => ({ value: path, label: path }));
	});

	function pathName(path: string): string {
		const separator = path.lastIndexOf('/');
		return separator > 0 && separator < path.length - 1 ? path.slice(separator + 1) : path;
	}

	function pathParent(path: string): string | undefined {
		const separator = path.lastIndexOf('/');
		if (separator > 0 && separator < path.length - 1) return path.slice(0, separator);
	}

	function setOpen(visible: boolean) {
		if (visible || (!contextPath.value && !restoringHistoryFocus)) open.value = visible;
	}

	function keepHistory(event: Event) {
		if (
			restoringHistoryFocus ||
			(event.target instanceof Element && event.target.closest('[data-ui="context-menu"]'))
		)
			event.preventDefault();
	}

	function setMenuOpen(path: string, visible: boolean) {
		if (visible) contextPath.value = path;
		else if (contextPath.value === path) contextPath.value = undefined;
	}

	function write(method: 'POST' | 'DELETE', path: string): Promise<void> {
		const operation = writes.then(async () => {
			if (method === 'POST') await client.request('path-history', method, { path });
			else await client.request('path-history?' + new URLSearchParams({ path }), method);
		});
		writes = operation.catch(() => undefined);
		return operation;
	}

	watch(
		() => props.path,
		(path, previous) => {
			if (!open.value || draft.value === previous) draft.value = path;
		},
	);
	watch(
		() => (props.loaded ? props.path : undefined),
		(path) => {
			if (path) void write('POST', path).catch(() => undefined);
		},
		{ immediate: true },
	);
	watch(
		() => props.enabled,
		(enabled) => {
			if (!enabled) open.value = false;
		},
	);

	watch(
		open,
		(visible) => {
			if (visible) void refresh();
			else read?.abort();
		},
		{ flush: 'sync' },
	);
	onScopeDispose(() => read?.abort());

	async function refresh(): Promise<void> {
		read?.abort();
		const request = new AbortController();
		read = request;
		const signal = AbortSignal.any([props.signal, request.signal, props.ctx.signal]);
		loading.value = true;
		failed.value = false;
		try {
			await writes;
			signal.throwIfAborted();
			const reader = new FileClient(props.ctx, signal);
			const { paths } = await reader.request('path-history', undefined, undefined, WorkspacePathHistorySchema);
			if (!signal.aborted) history.value = paths;
		} catch {
			if (!signal.aborted) failed.value = true;
		} finally {
			if (read === request) loading.value = false;
		}
	}

	function choose(path = draft.value): void {
		if (!props.enabled || !path.trim()) return;
		open.value = false;
		const typed = draft.value;
		void props.navigate(path).then((resolved) => {
			if (resolved !== undefined && !props.signal.aborted && draft.value === typed) draft.value = resolved;
		});
	}

	function selectPath(path: string, event: Event) {
		event.preventDefault();
		choose(path);
	}

	function cancel(event: Event) {
		if (!open.value && draft.value === props.path) return;
		event.preventDefault();
		event.stopPropagation();
		open.value = false;
		draft.value = props.path;
	}

	async function historyAction(action: string, path: string): Promise<void> {
		restoringHistoryFocus = true;
		if (action === 'remove') restoreHistoryFocus();
		try {
			if (action === 'copy') await copy(path);
			else if (action === 'remove') {
				await write('DELETE', path);
				if (props.signal.aborted) return;
				history.value = history.value.filter((item) => item !== path);
				if (open.value) void refresh();
			}
		} catch (cause) {
			if (!props.signal.aborted) client.report(cause);
		} finally {
			if (action === 'copy') restoreHistoryFocus();
		}
	}

	function restoreHistoryFocus() {
		if (!props.signal.aborted && props.enabled) {
			open.value = true;
			pathInput.value?.focus();
		}
		// Reka reconciles dismissal after the context menu and clipboard restore focus.
		requestAnimationFrame(() => {
			restoringHistoryFocus = false;
		});
	}
</script>

<template>
	<form class="workspace-file-path" @submit.prevent="choose()">
		<UiCombobox
			ref="pathInput"
			:open="open"
			:model-value="path"
			v-model:query="draft"
			:label="t('path')"
			:trigger-label="t('pathHistory.title')"
			:disabled="!enabled"
			:options="choices"
			:busy="loading"
			manual-filter
			preserve-query
			open-on-focus
			@select="selectPath"
			@update:open="setOpen"
			@escape="cancel"
			@interact-outside="keepHistory"
		>
			<template #leading><Folder :size="15" aria-hidden="true" /></template>
			<template #trigger>
				<UiButton
					type="button"
					class="path-history-toggle"
					appearance="ghost"
					icon-only
					:aria-label="t('pathHistory.title')"
					:title="t('pathHistory.title')"
				>
					<ChevronDown :size="16" aria-hidden="true" />
				</UiButton>
			</template>
			<template #option="{ option: { value: choice } }">
				<UiContextMenu
					:open="contextPath === choice"
					:disabled="!history.includes(choice)"
					:items="[
						{ id: 'copy', label: t('copyPath'), icon: Copy },
						{ id: 'remove', label: t('pathHistory.remove'), icon: Trash2, tone: 'danger' },
					]"
					@update:open="setMenuOpen(choice, $event)"
					@select="historyAction($event, choice)"
				>
					<div class="path-history-option" :data-ui-tooltip="choice">
						<span class="path-history-name">{{ pathName(choice) }}</span>
						<span v-if="pathParent(choice)" class="path-history-parent">{{ pathParent(choice) }}</span>
					</div>
				</UiContextMenu>
			</template>
			<template #empty>
				<div v-if="loading" class="path-history-loader" role="status" :aria-label="t('pathHistory.loading')">
					<LoaderCircle class="file-catalog-connection-spinner" :size="16" aria-hidden="true" />
				</div>
				<p v-else class="path-history-message" role="status">
					{{ t(failed ? 'pathHistory.failed' : 'pathHistory.empty') }}
				</p>
			</template>
		</UiCombobox>
	</form>
</template>

<style scoped>
	.workspace-file-path {
		min-width: 0;
		--ui-select-height: var(--workspace-control-height);
		--ui-select-radius: var(--workspace-control-radius);
		--ui-select-border: var(--ui-border);
		--ui-select-background: var(--ui-surface);
		--ui-select-trigger-shadow: none;
		--ui-control-padding-inline: 8px 4px;
		--ui-control-gap: 7px;
		font-weight: 500;
	}
	.workspace-file-path svg {
		flex: none;
		color: color-mix(in srgb, var(--ui-primary) 40%, var(--ui-muted));
	}
	.path-history-toggle {
		--ui-button-height: 24px;
		--ui-button-radius: 5px;
		margin-inline-start: 5px;
		box-shadow: -6px 0 0 -5px var(--workspace-panel-edge);
	}
	.path-history-option {
		display: grid;
		gap: 2px;
		width: 100%;
		min-width: 0;
		font: 500 13px / 1.4 var(--ui-font-family, system-ui, sans-serif);
	}

	.path-history-name,
	.path-history-parent {
		display: -webkit-box;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		overflow: hidden;
		overflow-wrap: anywhere;
	}

	.path-history-parent {
		color: var(--ui-muted);
		font-size: 11px;
	}

	.path-history-message {
		margin: 0;
		padding: 7px 8px;
		color: var(--ui-muted);
		font-size: 12px;
	}
	.path-history-loader {
		display: grid;
		min-block-size: 32px;
		place-items: center;
		color: var(--ui-muted);
	}
</style>
