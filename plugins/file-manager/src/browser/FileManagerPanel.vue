<script setup lang="ts">
	import { computed } from 'vue';
	import { UiButton, UiEmptyState, UiLoadingTiles } from 'nexus-terminal/browser/ui';
	import { FolderOpen } from '@lucide/vue';
	import SshHostTrust from '../../../../shared/browser/connections/SshHostTrust.vue';
	import FilePane from './FilePane.vue';
	import type { FileManagerI18n } from './file-manager-i18n.js';
	import type { FileTerminalDirectoryApi } from './file-manager-api.js';
	import type { FileManagerWindow } from './file-manager-window.js';

	const props = defineProps<{
		window: FileManagerWindow;
		i18n: FileManagerI18n;
		ownerId: string;
		active: boolean;
		filesOnly?: boolean;
		scale?: number;
		terminalDirectory?: FileTerminalDirectoryApi;
	}>();
	const emit = defineEmits<{ fileOpened: []; scale: [value: number] }>();
	const entry = computed(() => props.window.get(props.ownerId));
	const { t } = props.i18n;
</script>

<template>
	<FilePane
		v-if="entry?.session && entry.state === 'connected'"
		:key="entry.session.id"
		:owner-id="ownerId"
		:session-id="entry.session.id"
		:session-signal="entry.signal"
		:directory="entry.directory"
		:manager="window"
		:i18n="i18n"
		:files-only="filesOnly"
		:scale="scale"
		:terminal-directory="terminalDirectory"
		:enabled="active"
		connected
		@file-opened="emit('fileOpened')"
		@scale="emit('scale', $event)"
	/>
	<div v-else-if="active" class="file-manager-panel-state">
		<UiEmptyState
			v-if="entry?.state === 'disconnected'"
			:icon="FolderOpen"
			:title="t('sessionStatus.disconnected')"
		>
			<UiButton density="compact" @click="window.retry(ownerId)">{{ t('retryConnections') }}</UiButton>
		</UiEmptyState>
		<UiLoadingTiles v-else :label="t('sessionStatus.connecting')" />
	</div>
	<SshHostTrust
		:host="active ? entry?.host : undefined"
		:busy="entry?.state === 'opening'"
		:i18n="i18n"
		@confirm="window.confirm(ownerId)"
		@cancel="window.cancel(ownerId)"
	/>
</template>

<style scoped>
	.file-manager-panel-state {
		display: grid;
		flex: 1;
		min-width: 0;
		min-height: 0;
		place-items: center;
	}
</style>
