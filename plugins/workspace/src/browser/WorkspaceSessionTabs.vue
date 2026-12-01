<script setup lang="ts">
	import { computed } from 'vue';
	import type { AttachmentStatus } from './session-tab-status';
	import type { Connection } from '@nexus-terminal/connections/connections-client-api';
	import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
	import type { SessionInfo } from '../shared/workspace-types';
	import type { WorkspaceI18n } from './workspace-i18n';
	import type { FileManagerOpenFile } from './file-manager-api.js';
	import { provideWorkspaceDisplay, useWorkspaceCatalog } from './catalog/workspace-catalog';
	import type SessionPane from './SessionPane.vue';
	import FilesSessionPane from './FilesSessionPane.vue';
	const props = defineProps<{
		tabs: readonly SessionInfo[];
		active: string;
		connections: readonly Connection[];
		ctx: PluginContextApi;
		view: PluginWindowApi;
		i18n: WorkspaceI18n;
		terminalPane?: typeof SessionPane;
		openFile?: FileManagerOpenFile;
	}>();
	const hosts = computed(() => new Map(props.connections.map(({ id, host }) => [id, host])));
	const emit = defineEmits<{
		busy: [id: string, value: boolean];
		attachment: [id: string, value: AttachmentStatus];
	}>();

	// 文件和终端共用目录收藏与删除偏好，终端显示预览只在终端窗口初始化。
	if (props.terminalPane) provideWorkspaceDisplay();
	else void useWorkspaceCatalog().refresh();
</script>

<template>
	<div
		v-for="tab in tabs"
		:key="tab.id"
		v-show="active === tab.id"
		class="workspace-tab-panel"
		:data-state="active === tab.id ? 'active' : 'inactive'"
	>
		<component
			v-if="terminalPane"
			:is="terminalPane"
			:session="tab"
			:host="hosts.get(tab.connectionId)"
			:active="active === tab.id"
			:open-file="openFile"
			:ctx="ctx"
			:view="view"
			:i18n="i18n"
			@busy="(value) => emit('busy', tab.id, value)"
			@attachment="(value) => emit('attachment', tab.id, value)"
		/>
		<FilesSessionPane
			v-else
			:session="tab"
			:active="active === tab.id"
			:open-file="openFile"
			:ctx="ctx"
			:view="view"
			:i18n="i18n"
			@busy="(value) => emit('busy', tab.id, value)"
			@attachment="(value) => emit('attachment', tab.id, value)"
		/>
	</div>
</template>
