<script setup lang="ts">
	import { onScopeDispose, watch } from 'vue';
	import type { AttachmentStatus } from './session-tab-status';
	import { useCommandTargets } from './commands/command-targets';
	import type { PluginContextApi } from 'nexus-terminal/browser';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import type { SessionInfo } from '../shared/workspace-types';
	import type { WorkspaceI18n } from './workspace-i18n';
	import type { FileManagerOpenFile } from './file-manager-api.js';
	import { useSshRecovery } from './use-ssh-recovery';
	import WorkspaceHostTrust from './WorkspaceHostTrust.vue';
	import { useSessionTransport } from './use-session-transport';
	import { useWorkspaceTransfers } from './transfers/workspace-transfers';
	import { useWorkspaceFilesState } from './files/workspace-files-state';
	import { TerminalInput } from './terminal/terminal-input';
	import WorkspaceSurface from './presentation/WorkspaceSurface.vue';
	const props = defineProps<{
		session: SessionInfo;
		host?: string;
		active: boolean;
		ctx: PluginContextApi;
		view: PluginWindowApi;
		i18n: WorkspaceI18n;
		openFile?: FileManagerOpenFile;
	}>();
	const emit = defineEmits<{ busy: [value: boolean]; attachment: [value: AttachmentStatus] }>();
	const transport = useSessionTransport(props.ctx, props.session.id, props.view.signal, {
		suspended: () => props.session.state === 'suspended',

		canReconnect: () => !props.session.markedForSuspend || !document.hidden,
	});

	const recoverAttachment = () => {
		if (props.active && !document.hidden && props.view.state.value.mode !== 'minimized') transport.recover();
	};

	document.addEventListener('visibilitychange', recoverAttachment);
	window.addEventListener('pageshow', recoverAttachment);
	window.addEventListener('online', recoverAttachment);
	onScopeDispose(() => {
		document.removeEventListener('visibilitychange', recoverAttachment);
		window.removeEventListener('pageshow', recoverAttachment);
		window.removeEventListener('online', recoverAttachment);
	});
	watch(
		[() => props.active, () => props.session.state, () => props.view.state.value.mode, transport.attached],
		recoverAttachment,
	);
	const transfers = useWorkspaceTransfers();
	const files = useWorkspaceFilesState();
	watch(
		transport.generation,
		() => {
			transfers?.abortUploads(props.session.id);
			files.dropClipboard(props.session.id);
		},
		{ flush: 'sync' },
	);
	const recovery = useSshRecovery(
		props.ctx,
		props.session.id,
		props.view.signal,
		() => props.active && props.view.state.value.mode !== 'minimized',
		transport,
	);
	const input = new TerminalInput(transport);
	onScopeDispose(() => input.dispose());
	let attached = false;
	watch(
		[transport.connected, transport.connecting, transport.terminalClosed, transport.sshLost, recovery.phase],
		([connected, connecting, closed, lost, phase]) => {
			if (connected) attached = true;
			let state: AttachmentStatus = 'disconnected';
			if (lost) {
				if (phase === 'dialing' || phase === 'waiting') state = 'ssh-reconnecting';
			} else if (!closed) {
				if (connected) state = 'connected';
				else if (connecting) state = attached ? 'reconnecting' : 'connecting';
			}
			emit('attachment', state);
		},
		{ immediate: true, flush: 'sync' },
	);

	onScopeDispose(
		useCommandTargets().register(props.session.id, {
			get name() {
				return props.session.name;
			},

			input,

			ready: () => transport.canInput.value,
		}),
	);
</script>
<template>
	<WorkspaceSurface
		:context="{
			...props,
			transport,
			recovery,
			input,
			busy: (value) => emit('busy', value),
		}"
	/>
	<WorkspaceHostTrust
		:host="active ? recovery.host.value : undefined"
		:i18n="i18n"
		@confirm="recovery.confirm"
		@cancel="recovery.cancel"
	/>
</template>
