<script setup lang="ts">
	import { computed, onScopeDispose, ref, watch } from 'vue';
	import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
	import type { SessionInfo } from '../shared/workspace-types';
	import type { FileManagerOpenFile } from './file-manager-api';
	import type { AttachmentStatus } from './session-tab-status';
	import type { WorkspaceI18n } from './workspace-i18n';
	import { useWorkspaceFilesState } from './files/workspace-files-state';
	import { useWorkspaceTransfers } from './transfers/workspace-transfers';
	import FilePane from './FilePane.vue';
	const props = defineProps<{
		session: SessionInfo;
		active: boolean;
		ctx: PluginContextApi;
		view: PluginWindowApi;
		i18n: WorkspaceI18n;
		openFile?: FileManagerOpenFile;
	}>();
	const emit = defineEmits<{ busy: [value: boolean]; attachment: [value: AttachmentStatus] }>();
	const files = useWorkspaceFilesState();
	const transfers = useWorkspaceTransfers();
	const id = props.session.id;
	const signal = AbortSignal.any([props.ctx.signal, props.view.signal]);
	const detached = ref(signal.aborted);
	const attachment = computed<AttachmentStatus>(() =>
		detached.value ? 'disconnected' : props.session.state === 'attached' ? 'connected' : 'connecting',
	);
	const connected = computed(() => attachment.value === 'connected');
	if (!signal.aborted) {
		const socket = props.ctx.app.ws.connect('/file-session?sessionId=' + encodeURIComponent(id), {
			signal,

			onDisconnected() {
				detached.value = true;
			},
		});
		onScopeDispose(() => socket.close());
	}
	onScopeDispose(() => {
		transfers?.abortUploads(id);
		files.dropClipboard(id);
	});
	watch(attachment, (value) => emit('attachment', value), { immediate: true, flush: 'sync' });
</script>

<template>
	<div class="workspace-file-slot workspace-files-session">
		<FilePane
			:session-id="session.id"
			:enabled="active && connected"
			:connected="connected"
			:ctx="ctx"
			:view="view"
			:i18n="i18n"
			:open-file="openFile"
			files-only
			@busy="emit('busy', $event)"
		/>
	</div>
</template>
