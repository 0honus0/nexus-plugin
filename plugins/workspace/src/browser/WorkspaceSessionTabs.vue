<script setup lang="ts">
	import { computed } from 'vue';
	import type { AttachmentStatus } from './session-tab-status';
	import type { Connection } from '@nexus-terminal/connections/connections-client-api';
	import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
	import type { SessionInfo } from '../shared/workspace-types';
	import type { WorkspaceI18n } from './workspace-i18n';
	import { provideWorkspaceDisplay } from './catalog/workspace-catalog';
	import type SessionPane from './SessionPane.vue';
	const props = defineProps<{
		tabs: readonly SessionInfo[];
		active: string;
		connections: readonly Connection[];
		ctx: PluginContextApi;
		view: PluginWindowApi;
		i18n: WorkspaceI18n;
		terminalPane: typeof SessionPane;
	}>();
	const addresses = computed(() => new Map(props.connections.map(({ id, host, port }) => [id, { host, port }])));
	const emit = defineEmits<{ attachment: [id: string, value: AttachmentStatus] }>();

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
			:address="addresses.get(tab.connectionId)"
			:active="active === tab.id"
			:ctx="ctx"
			:view="view"
			:i18n="i18n"
			@attachment="(value) => emit('attachment', tab.id, value)"
		/>
	</div>
</template>
