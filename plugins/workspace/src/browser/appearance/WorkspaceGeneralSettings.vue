<script setup lang="ts">
	import { Keyboard, Trash2 } from '@lucide/vue';
	import { computed } from 'vue';
	import { UiFormRow, UiSelect, UiSwitch } from 'nexus-terminal/browser/ui';
	import { LocalEchoModeSchema } from '../../shared/workspace-catalog-types';
	import { useWorkspaceCatalog } from '../catalog/workspace-catalog';
	import type { WorkspaceI18n } from '../workspace-i18n';
	import { useWorkspaceFileWindow } from '../workspace-file-window.js';
	const props = defineProps<{ i18n: WorkspaceI18n }>();
	const catalog = useWorkspaceCatalog();
	const files = useWorkspaceFileWindow();
	const echoOptions = computed(() =>
		LocalEchoModeSchema.options.map((value) => ({
			value,
			label: props.i18n.t('general.' + value),
		})),
	);
</script>
<template>
	<div class="workspace-tool-panel workspace-general-panel">
		<UiFormRow class="workspace-general-row" :label="i18n.t('general.localEcho')" :icon="Keyboard" v-slot="field">
			<UiSelect
				:id="field.id"
				:model-value="catalog.state.value.preferences.localEcho"
				:disabled="!catalog.loaded.value"
				:options="echoOptions"
				appearance="filled"
				text-align="center"
				@update:model-value="catalog.preferences({ localEcho: LocalEchoModeSchema.parse($event) })"
			/>
		</UiFormRow>
		<UiFormRow
			class="workspace-general-row"
			:label="i18n.t('general.confirmFileDeletion')"
			:icon="Trash2"
			v-slot="field"
		>
			<UiSwitch
				:id="field.id"
				:model-value="files?.confirmDeletion.value ?? true"
				:disabled="!files?.preferencesLoaded.value"
				@update:model-value="files?.setConfirmDeletion($event)"
			/>
		</UiFormRow>
	</div>
</template>
<style scoped>
	.workspace-general-panel {
		gap: 0;
	}
	.workspace-general-panel .workspace-general-row {
		--ui-form-control-width: 88px;
		min-block-size: 56px;
		padding-block: 8px;
		flex-wrap: nowrap;
		gap: 10px;
	}
	.workspace-general-row :deep(.ui-form-row__body) {
		flex: 1;
		overflow-wrap: anywhere;
	}
	.workspace-general-row + .workspace-general-row {
		border-block-start: 1px solid var(--ui-border-subtle, var(--ui-border));
	}
</style>
