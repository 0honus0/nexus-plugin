<script setup lang="ts">
	import { computed, inject } from 'vue';
	import type { PluginContextApi } from 'nexus-terminal/browser';
	import type { ToolbarLayout } from '@nexus-terminal/file-manager/file-manager-api';
	import type { SessionInfo } from '../shared/workspace-types.js';
	import { useWorkspaceFilePane } from './workspace-file-window.js';
	import { panePresentationKey } from './presentation/pane-presentation.js';

	const props = defineProps<{
		session: SessionInfo;
		active: boolean;
		ctx: PluginContextApi;
		sheet: boolean;
		editing: boolean;
		terminalAvailable: boolean;
	}>();
	const toolbar = defineModel<ToolbarLayout>('toolbar');
	const { opened, terminalDirectory } = useWorkspaceFilePane(props);
	const presentation = inject(panePresentationKey);
	const scale = computed(() => presentation?.scales.files ?? presentation?.defaultScale('files'));

	function setScale(value: number): void {
		if (!presentation) return;
		presentation.scales.files = value;
		presentation.changed('files');
	}
</script>

<template>
	<component
		v-if="opened"
		:is="opened.owner.panel"
		:owner-id="opened.id"
		:active="active"
		:sheet="sheet"
		:editing="editing"
		v-model:toolbar="toolbar"
		:scale="scale"
		:terminal-directory="terminalDirectory"
		@scale="setScale"
	/>
</template>
