<script setup lang="ts">
	import { computed, onScopeDispose, watch } from 'vue';
	import type { AttachmentStatus } from './session-tab-status';
	import { useCommandTargets } from './commands/command-targets';
	import type { PluginContextApi } from 'nexus-terminal/browser';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import type { SessionInfo } from '../shared/workspace-types';
	import type { WorkspaceI18n } from './workspace-i18n';
	import { useSshRecovery } from './use-ssh-recovery';
	import WorkspaceHostTrust from './connections/SshHostTrust.vue';
	import type { ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
	import { useSessionTransport } from './use-session-transport';
	import { TerminalInput } from './terminal/terminal-input';
	import WorkspaceSurface from './presentation/WorkspaceSurface.vue';
	const props = defineProps<{
		session: SessionInfo;
		connections?: ConnectionsClientApi;
		active: boolean;
		ctx: PluginContextApi;
		view: PluginWindowApi;
		i18n: WorkspaceI18n;
	}>();
	const emit = defineEmits<{ attachment: [value: AttachmentStatus]; attached: [id: string] }>();
	const { lifecycle } = props.ctx.app;

	const available = () => lifecycle.state.value.foreground && lifecycle.state.value.online;

	const selected = () => props.active && props.view.state.value.mode !== 'minimized';

	const transport = useSessionTransport(props.ctx, props.session.id, props.view.signal, {
		suspended: () => props.session.state === 'suspended',

		onAttached: (id) => emit('attached', id),

		canReconnect: () =>
			lifecycle.state.value.online && (!props.session.markedForSuspend || lifecycle.state.value.foreground),
	});
	onScopeDispose(
		props.view.onBeforeClose((event) => {
			if (!props.session.markedForSuspend) return;
			const cancel = transport.deferRelease(event);
			void props.view.requestClose().then(cancel, cancel);
		}),
	);

	const recoverAttachment = () => {
		if (selected() && available()) transport.recover();
	};

	onScopeDispose(lifecycle.onResume(recoverAttachment, props.view.signal));
	watch([selected, () => props.session.state, transport.attached], recoverAttachment);
	const recovery = useSshRecovery(props.ctx, props.session.id, props.view.signal, selected, transport, available);
	const identity = computed(() => {
		const host = props.active ? recovery.host.value : undefined;
		return host && { ...host, address: props.session.endpoint };
	});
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
			session,
			active,
			ctx,
			view,
			i18n,
			host: session.endpoint.host,
			transport,
			recovery,
			input,
		}"
	/>
	<WorkspaceHostTrust
		:host="identity"
		:i18n="i18n"
		@confirm="recovery.confirm(connections)"
		@cancel="recovery.cancel"
	/>
</template>
