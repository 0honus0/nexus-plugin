<script setup lang="ts">
	import { computed, inject, watch } from 'vue';
	import type { PluginContextApi } from 'nexus-terminal/browser';
	import type { FileTerminalDirectoryApi } from '@nexus-terminal/file-manager/file-manager-api';
	import type { SessionInfo } from '../shared/workspace-types.js';
	import { TerminalDirectorySchema } from '../shared/terminal-directory-types.js';
	import { useWorkspaceFileWindow } from './workspace-file-window.js';
	import { panePresentationKey } from './presentation/pane-presentation.js';

	const props = defineProps<{
		session: SessionInfo;
		active: boolean;
		ctx: PluginContextApi;
		terminalAvailable: boolean;
	}>();
	const emit = defineEmits<{ busy: [value: boolean]; fileOpened: [] }>();
	const files = useWorkspaceFileWindow();
	const presentation = inject(panePresentationKey);
	const scale = computed(() => presentation?.scales.files ?? presentation?.defaultScale('files'));
	const route = computed(() => 'sessions/' + props.session.id + '/terminal-directory');
	watch(
		[files, () => props.active],
		([window, active]) => {
			if (active) window?.openSession(props.session.id, props.session.connectionId);
		},
		{ immediate: true },
	);
	const terminalDirectory: FileTerminalDirectoryApi = {
		async read(signal) {
			const { path } = await props.ctx.app.http.json(route.value, TerminalDirectorySchema, { signal });
			return path;
		},

		async change(path, signal) {
			await props.ctx.app.http.json(route.value, TerminalDirectorySchema, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ path }),
				signal,
			});
		},
	};

	function setScale(value: number): void {
		if (!presentation) return;
		presentation.scales.files = value;
		presentation.changed('files');
	}
</script>

<template>
	<component
		v-if="files"
		:is="files.panel"
		:owner-id="session.id"
		:active="active"
		:scale="scale"
		:terminal-directory="terminalAvailable ? terminalDirectory : undefined"
		@scale="setScale"
		@busy="emit('busy', $event)"
		@file-opened="emit('fileOpened')"
	/>
</template>
