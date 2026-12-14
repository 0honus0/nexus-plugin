<script setup lang="ts">
	import { computed, inject, shallowRef, watch } from 'vue';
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
		sheet: boolean;
		terminalAvailable: boolean;
	}>();
	const files = useWorkspaceFileWindow();
	const opened = shallowRef<typeof files.value>();
	const binding = shallowRef<string>();
	watch(
		[files, () => props.active],
		([owner, active]) => {
			if (owner !== opened.value) opened.value = undefined;
			if (!owner || !active || opened.value || props.ctx.signal.aborted) return;
			// Keep a visited panel mounted for drafts and directory state. The tab owns release.
			const { id, connectionId, endpoint } = props.session;
			owner.openSession(id, { connectionId, endpoint });
			binding.value = endpoint.binding;
			opened.value = owner;
		},
		{ immediate: true },
	);
	const presentation = inject(panePresentationKey);
	const scale = computed(() => presentation?.scales.files ?? presentation?.defaultScale('files'));
	const route = computed(() => 'sessions/' + props.session.id + '/terminal-directory');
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
		v-if="opened"
		:is="opened.panel"
		:owner-id="session.id"
		:active="active"
		:sheet="sheet"
		:scale="scale"
		:terminal-directory="terminalAvailable && binding === session.endpoint.binding ? terminalDirectory : undefined"
		@scale="setScale"
	/>
</template>
