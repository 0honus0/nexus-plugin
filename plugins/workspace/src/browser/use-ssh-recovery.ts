import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { SessionReconnectResultSchema, type HostConfirmation } from '../shared/workspace-types';
import type { SessionTransport } from './use-session-transport';
import { WorkspaceClient } from './workspace-client';
import { describeWorkspaceError } from './workspace-error';
import { acceptWorkspaceHost, type WorkspaceHostTrust } from './workspace-host-trust';

const retryDelays = [2000, 4000, 8000];

const transient = new Set([
	'ERR_NETWORK',
	'CONNECTIONS_PROXY_FAILED',
	'CONNECTIONS_PROXY_TIMEOUT',
	'SSH_CHANNEL_FAILED',
	'SSH_CONNECTION_CLOSED',
	'SSH_CONNECTION_FAILED',
	'SSH_CONNECTION_REFUSED',
	'SSH_CONNECTION_RESET',
	'SSH_CONNECTION_TIMEOUT',
	'SSH_HANDSHAKE_CLOSED',
	'SSH_HANDSHAKE_TIMEOUT',
	'SSH_HOST_LOOKUP_FAILED',
	'SSH_HOST_UNREACHABLE',
	'WORKSPACE_SESSION_BUSY',
	'WORKSPACE_SESSION_DISCONNECTED',
	'WORKSPACE_RECONNECT_TIMEOUT',
]);

export function useSshRecovery(
	ctx: PluginContextApi,
	id: string,
	viewSignal: AbortSignal,
	enabled: () => boolean,
	transport: SessionTransport,
) {
	const phase = ref<'idle' | 'waiting' | 'dialing' | 'failed'>('idle');
	const failure = ref<string>();
	const host = shallowRef<HostConfirmation>();
	const stopped = ref(false);
	const signal = AbortSignal.any([ctx.signal, viewSignal]);
	let pending: AbortController | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let attempts = 0;
	let trust: WorkspaceHostTrust = {};

	const active = () => enabled() && transport.attached.value && transport.sshLost.value && !signal.aborted;

	function clear() {
		clearTimeout(timer);
		timer = undefined;
		pending?.abort();
		pending = undefined;
		host.value = undefined;
		trust = {};
	}

	function schedule() {
		if (!active() || stopped.value || pending || timer !== undefined || host.value) return;
		const delay = retryDelays[attempts];
		if (delay === undefined) {
			phase.value = 'failed';
			return;
		}
		phase.value = 'waiting';
		timer = setTimeout(() => {
			timer = undefined;
			if (active() && !stopped.value) void dial(false);
		}, delay);
	}

	async function dial(manual: boolean) {
		if (!active() || pending) return;
		clearTimeout(timer);
		timer = undefined;
		if (!manual) attempts++;
		const controller = new AbortController();
		pending = controller;
		phase.value = 'dialing';
		const client = new WorkspaceClient(ctx, AbortSignal.any([signal, controller.signal]));
		try {
			const { result } = await client.request(
				'sessions/' + id + '/reconnect',
				'POST',
				{ manual, ...trust },
				SessionReconnectResultSchema,
			);
			if (pending !== controller || !active()) return;
			if (result.state === 'confirm-host') {
				stopped.value = true;
				phase.value = 'failed';
				host.value = result;
			}
			// A fresh WebSocket snapshot confirms which shell actually owns the tab.
		} catch (cause) {
			if (pending !== controller || !active()) return;
			const code = String(describeWorkspaceError(cause, 'reconnect', 'WORKSPACE_OPERATION_FAILED').code);
			failure.value = code;
			phase.value = 'failed';
			if (manual || !(transient.has(code) || cause instanceof TypeError)) stopped.value = true;
		} finally {
			if (pending === controller) {
				pending = undefined;
				if (phase.value === 'failed') schedule();
			}
		}
	}

	function retry() {
		if (!active() || host.value || phase.value === 'dialing') return;
		failure.value = undefined;
		void dial(true);
	}

	function cancel() {
		clear();
		stopped.value = true;
		phase.value = 'failed';
	}

	function confirm() {
		const confirmation = host.value;
		if (!confirmation || !active()) return;
		trust = acceptWorkspaceHost(trust, confirmation);
		host.value = undefined;
		retry();
	}

	watch(
		[transport.sshLost, transport.attached, enabled],
		([lost, attached, foreground]) => {
			if (!lost) {
				clear();
				attempts = 0;
				stopped.value = false;
				failure.value = undefined;
				phase.value = 'idle';
			} else if (!attached || !foreground) {
				if (host.value) stopped.value = true;
				clear();
				phase.value = 'failed';
			} else schedule();
		},
		{ immediate: true },
	);
	signal.addEventListener('abort', clear, { once: true });
	onScopeDispose(() => {
		signal.removeEventListener('abort', clear);
		clear();
	});

	return {
		host,
		phase,
		failure,
		canRetry: computed(() => active() && phase.value !== 'dialing' && !host.value),
		retry,
		cancel,
		confirm,
	};
}

export type SshRecovery = ReturnType<typeof useSshRecovery>;
