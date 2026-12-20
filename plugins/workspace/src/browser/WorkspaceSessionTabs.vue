<script setup lang="ts">
	import type { AttachmentStatus } from './session-tab-status';
	import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
	import type { SessionInfo } from '../shared/workspace-types';
	import type { WorkspaceI18n } from './workspace-i18n';
	import { provideWorkspaceDisplay } from './catalog/workspace-catalog';
	import type { ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
	import type SessionPane from './SessionPane.vue';
	const props = defineProps<{
		tabs: readonly SessionInfo[];
		active: string;
		ctx: PluginContextApi;
		view: PluginWindowApi;
		i18n: WorkspaceI18n;
		terminalPane: typeof SessionPane;
		connections?: ConnectionsClientApi;
	}>();
	const emit = defineEmits<{
		attachment: [id: string, value: AttachmentStatus];
		attached: [id: string, attachmentId: string];
	}>();

	provideWorkspaceDisplay();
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
			:is="terminalPane"
			:session="tab"
			:connections="connections"
			:active="active === tab.id"
			:ctx="ctx"
			:view="view"
			:i18n="i18n"
			@attached="(id) => emit('attached', tab.id, id)"
			@attachment="(value) => emit('attachment', tab.id, value)"
		/>
	</div>
</template>
