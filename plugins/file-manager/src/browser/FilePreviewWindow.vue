<script setup lang="ts">
	import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
	import { useEventListener } from '@vueuse/core';
	import { useI18n } from 'vue-i18n';
	import {
		UiButton,
		UiDialog,
		UiEmptyState,
		UiField,
		UiInput,
		UiLoadingTiles,
		UiSelect,
	} from 'nexus-terminal/browser/ui';
	import type { PluginBrowserLogApi, PluginWindowApi } from 'nexus-terminal/browser';
	import type { FileManagerFile } from './file-document-types.js';
	import { File, Settings2 } from '@lucide/vue';
	import type { EditorPreferences } from './editor-preferences.js';
	import { isDirty, type PreviewDocument } from './preview-document.js';
	import { language, messages } from './messages.js';

	const props = defineProps<{
		tabs: readonly PreviewDocument[];
		view: PluginWindowApi;
		log: Pick<PluginBrowserLogApi, 'report'>;
		editorPreferences: EditorPreferences;
	}>();
	const active = defineModel<string | undefined>('active');
	const emit = defineEmits<{ close: [ids: readonly string[]]; open: [file: FileManagerFile] }>();
	const { locale } = useI18n({ useScope: 'global' });
	const copy = computed(() => messages[language(locale.value)]);
	const preview = shallowRef<(typeof import('./FilePreview.vue'))['default']>();
	const loadFailed = ref(false);
	const visible = computed(() => props.view.state.value.mode !== 'minimized');
	const focused = computed(() => visible.value && props.view.state.value.focused);
	const editorSettingsOpen = ref(false);
	const locationOpen = ref(false);
	const activeFile = computed(() => props.tabs.find((tab) => tab.id === active.value)?.file);
	const settings = props.editorPreferences.value;
	const fontFamily = ref(settings.value.fontFamily);
	const fontSizes = Array.from({ length: 33 }, (_, i) => ({ value: String(i + 8), label: i + 8 + ' px' }));
	const scopes = computed(() => [
		{ value: 'shared', label: copy.value.editor.shared },
		{ value: 'session', label: copy.value.editor.perSession },
	]);

	function keepsViewport(tab: PreviewDocument) {
		return tab.format.kind === 'docx' || tab.format.kind === 'pdf';
	}

	async function loadPreview() {
		loadFailed.value = false;
		try {
			const module = await import('./FilePreview.vue');
			if (!props.view.signal.aborted) preview.value = module.default;
		} catch {
			if (!props.view.signal.aborted) loadFailed.value = true;
		}
	}

	void loadPreview();

	const discardTarget = ref<{ tabIds: readonly string[] } | { resolve: (discard: boolean) => void }>();
	const discardOpen = computed({
		get: () => discardTarget.value !== undefined,

		set: (open) => {
			if (!open) finishDiscard(false);
		},
	});

	onScopeDispose(
		props.view.onBeforeClose(async (event) => {
			if (discardTarget.value || props.tabs.some((tab) => tab.saving)) {
				event.preventDefault();
				return;
			}
			if (!props.tabs.some(isDirty)) return;
			const discard = await new Promise<boolean>((resolve) => {
				discardTarget.value = { resolve };
			});
			if (!discard) event.preventDefault();
		}),
	);
	onScopeDispose(() => finishDiscard(false));

	const closeActions = ['closeTab', 'closeOthers', 'closeLeft', 'closeRight'] as const;

	function tabsForClose(id: string, action: string): readonly PreviewDocument[] {
		const index = props.tabs.findIndex((tab) => tab.id === id);
		if (index < 0) return [];
		switch (action) {
			case 'closeTab':
				return [props.tabs[index]];
			case 'closeOthers':
				return props.tabs.filter((tab) => tab.id !== id);
			case 'closeLeft':
				return props.tabs.slice(0, index);
			case 'closeRight':
				return props.tabs.slice(index + 1);
			default:
				return [];
		}
	}

	function requestClose(tabs: readonly PreviewDocument[]) {
		if (!tabs.length || discardTarget.value || tabs.some((tab) => tab.saving)) return;
		const ids = tabs.map((tab) => tab.id);
		if (tabs.some(isDirty)) discardTarget.value = { tabIds: ids };
		else emit('close', ids);
	}

	onScopeDispose(
		props.view.registerTabs({
			items: computed(() =>
				props.tabs.map((tab) => ({
					id: tab.id,
					label: tab.file.name,
					closable: true,
					menu: closeActions.map((id) => {
						const targets = tabsForClose(tab.id, id);
						return {
							id,
							label: copy.value.editor[id],
							disabled: !targets.length || targets.some((item) => item.saving),
						};
					}),
					status: tab.saving
						? { tone: 'info' as const, busy: true, label: copy.value.saving }
						: isDirty(tab)
							? { tone: 'warning' as const, label: copy.value.unsaved }
							: undefined,
				})),
			),
			activeId: active,

			onSelect(id) {
				active.value = id;
			},

			onClose(id) {
				requestClose(tabsForClose(id, 'closeTab'));
			},

			onMenuSelect(id, action) {
				requestClose(tabsForClose(id, action));
			},
		}),
	);

	onScopeDispose(
		props.view.registerActions({
			items: computed(() => [{ id: 'editor-settings', label: copy.value.editor.settings, icon: Settings2 }]),

			onSelect(id) {
				if (id !== 'editor-settings') return;
				fontFamily.value = settings.value.fontFamily;
				editorSettingsOpen.value = true;
			},
		}),
	);

	useEventListener(
		window,
		'keydown',
		(event) => {
			if (
				!focused.value ||
				!event.altKey ||
				event.ctrlKey ||
				event.metaKey ||
				event.shiftKey ||
				(event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') ||
				props.tabs.length < 2 ||
				discardTarget.value ||
				locationOpen.value ||
				editorSettingsOpen.value
			)
				return;
			const current = props.tabs.findIndex((tab) => tab.id === active.value);
			if (current < 0) return;
			event.preventDefault();
			event.stopPropagation();
			const direction = event.key === 'ArrowRight' ? 1 : -1;
			active.value = props.tabs[(current + props.tabs.length + direction) % props.tabs.length].id;
		},
		{ capture: true },
	);

	watch(
		() => props.tabs.some(isDirty),
		(dirty, _, onCleanup) => {
			if (!dirty) return;

			const beforeUnload = (event: BeforeUnloadEvent) => {
				event.preventDefault();
				event.returnValue = true;
			};

			window.addEventListener('beforeunload', beforeUnload);
			onCleanup(() => window.removeEventListener('beforeunload', beforeUnload));
		},
		{ immediate: true },
	);

	function finishDiscard(discard: boolean) {
		const target = discardTarget.value;
		discardTarget.value = undefined;
		if (!target) return;
		if ('resolve' in target) target.resolve(discard);
		else if (discard && !props.tabs.some((tab) => target.tabIds.includes(tab.id) && tab.saving))
			emit('close', target.tabIds);
	}
</script>

<template>
	<div class="file-preview-window">
		<template v-if="preview">
			<component
				:is="preview"
				v-for="tab in tabs"
				v-show="tab.id === active || keepsViewport(tab)"
				:key="tab.id"
				:tab="tab"
				:signal="view.signal"
				:log="log"
				:visible="tab.id === active && visible"
				:focused="tab.id === active && focused"
				:editor-settings="settings"
				:class="{ 'file-preview-window__persistent': keepsViewport(tab) }"
				:inert="keepsViewport(tab) && tab.id !== active ? true : undefined"
				@location="locationOpen = true"
				@open="emit('open', $event)"
			/>
		</template>
		<UiEmptyState v-else-if="loadFailed" :icon="File" :title="copy.previewStatus.failed">
			<UiButton @click="loadPreview">{{ copy.refresh }}</UiButton>
		</UiEmptyState>
		<UiLoadingTiles
			v-else-if="tabs.length"
			class="file-preview-window__empty"
			:label="copy.previewStatus.loading"
		/>
		<p v-if="!tabs.length" class="file-preview-window__empty" role="status">{{ copy.empty }}</p>
		<UiDialog
			v-if="activeFile"
			v-model:open="locationOpen"
			:title="copy.editor.location"
			:close-label="copy.editor.close"
		>
			<div class="file-preview-window__location-details" data-ui-selection="text">
				<strong dir="auto">{{ activeFile.connectionName }}</strong>
				<code dir="ltr">{{ activeFile.path }}</code>
			</div>
			<template #footer>
				<UiButton @click="locationOpen = false">{{ copy.editor.close }}</UiButton>
			</template>
		</UiDialog>
		<UiDialog v-model:open="discardOpen" :title="copy.unsaved" :close-label="copy.cancel">
			<p>
				{{
					discardTarget && 'resolve' in discardTarget
						? copy.discardWindowQuestion
						: discardTarget?.tabIds.length === 1
							? copy.discardQuestion
							: copy.editor.discardTabs
				}}
			</p>
			<template #footer>
				<UiButton appearance="ghost" @click="discardOpen = false">{{ copy.cancel }}</UiButton>
				<UiButton tone="danger" @click="finishDiscard(true)">{{ copy.discard }}</UiButton>
			</template>
		</UiDialog>
		<UiDialog v-model:open="editorSettingsOpen" :title="copy.editor.settings" :close-label="copy.editor.close">
			<div class="editor-settings">
				<UiField :label="copy.editor.tabScope" v-slot="field">
					<UiSelect
						v-bind="field"
						block
						:options="scopes"
						:model-value="settings.tabScope"
						@update:model-value="
							(value) =>
								editorPreferences.update({ tabScope: value === 'session' ? 'session' : 'shared' })
						"
					/>
				</UiField>
				<UiField :label="copy.editor.wideFontSize" v-slot="field">
					<UiSelect
						v-bind="field"
						block
						:options="fontSizes"
						:model-value="String(settings.wideFontSize)"
						@update:model-value="(value) => editorPreferences.update({ wideFontSize: Number(value) })"
					/>
				</UiField>
				<UiField :label="copy.editor.narrowFontSize" v-slot="field">
					<UiSelect
						v-bind="field"
						block
						:options="fontSizes"
						:model-value="String(settings.narrowFontSize)"
						@update:model-value="(value) => editorPreferences.update({ narrowFontSize: Number(value) })"
					/>
				</UiField>
				<UiField :label="copy.editor.fontFamily" v-slot="field">
					<UiInput
						v-bind="field"
						v-model="fontFamily"
						:placeholder="copy.editor.defaultFont"
						maxlength="240"
						@change="editorPreferences.update({ fontFamily })"
					/>
				</UiField>
			</div>
			<template #footer>
				<UiButton @click="editorSettingsOpen = false">{{ copy.editor.close }}</UiButton>
			</template>
		</UiDialog>
	</div>
</template>

<style scoped>
	.file-preview-window {
		position: relative;
		height: 100%;
		min-height: 0;
	}
	.file-preview-window__location-details {
		display: grid;
		gap: 6px;
		overflow-wrap: anywhere;
		user-select: text;
	}
	.file-preview-window__location-details code {
		color: var(--ui-muted);
		white-space: pre-wrap;
		word-break: break-all;
	}
	.file-preview-window__persistent {
		position: absolute;
		inset: 0;
	}
	/* Keep the viewport laid out so switching tabs preserves its scroll position. */
	.file-preview-window__persistent[inert] {
		visibility: hidden;
	}
	.file-preview-window__empty {
		display: grid;
		height: 100%;
		margin: 0;
		place-items: center;
		align-content: center;
		color: var(--ui-muted);
	}
	.editor-settings {
		display: grid;
		gap: 12px;
	}
</style>
