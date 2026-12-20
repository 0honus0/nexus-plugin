import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { PluginHttpError, type PluginContextApi } from 'nexus-terminal/browser';
import { SessionReconnectResultSchema } from '../shared/workspace-types';
import type { SessionTransport } from './use-session-transport';
import { WorkspaceClient } from './workspace-client';
import { terminalErrorCode } from './workspace-error.js';
import type { ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
import type { HostTrust, HostConfirmation } from '@nexus-terminal/connections/ssh-host-trust';

const retryDelays = [2000, 4000, 8000];

function retryable(cause: unknown) {
	// The SDK keeps Fetch's TypeError on network failure. Dial errors use HTTP 503.
	return (
		cause instanceof TypeError ||
		(cause instanceof PluginHttpError &&
			(cause.status === 503 ||
				cause.code === 'WORKSPACE_SESSION_BUSY' ||
				cause.code === 'WORKSPACE_SESSION_DISCONNECTED' ||
				cause.code === 'WORKSPACE_RECONNECT_TIMEOUT'))
	);
}

export function useSshRecovery(
	ctx: PluginContextApi,
	id: string,
	viewSignal: AbortSignal,
	enabled: () => boolean,
	transport: SessionTransport,
	available: () => boolean,
) {
	const phase = ref<'idle' | 'waiting' | 'dialing' | 'failed'>('idle');
	const failure = ref<string>();
	const host = shallowRef<HostConfirmation>();
	const stopped = ref(false);
	const signal = AbortSignal.any([ctx.signal, viewSignal]);
	let pending: { controller: AbortController; manual: boolean } | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let attempts = 0;
	let trust: HostTrust = {};

	const active = () => enabled() && transport.attached.value && transport.sshLost.value && !signal.aborted;

	function clearTimer() {
		clearTimeout(timer);
		timer = undefined;
	}

	function abortDial() {
		const attempt = pending;
		pending = undefined;
		attempt?.controller.abort();
	}

	function clear() {
		clearTimer();
		abortDial();
		host.value = undefined;
		trust = {};
	}

	function schedule() {
		if (
			!active() ||
			!available() ||
			stopped.value ||
			phase.value === 'dialing' ||
			timer !== undefined ||
			host.value
		)
			return;
		const delay = retryDelays[attempts];
		if (delay === undefined) {
			phase.value = 'failed';
			return;
		}
		phase.value = 'waiting';
		timer = setTimeout(() => {
			timer = undefined;
			if (!stopped.value) void dial(false);
		}, delay);
	}

	async function dial(manual: boolean) {
		if (!active() || pending || (!manual && !available())) return;
		clearTimer();
		if (!manual) attempts++;
		const controller = new AbortController();
		const attempt = { controller, manual };
		pending = attempt;
		phase.value = 'dialing';
		const client = new WorkspaceClient(ctx, AbortSignal.any([signal, controller.signal]));
		try {
			const { result } = await client.request(
				'sessions/' + id + '/reconnect',
				'POST',
				{ manual, ...trust },
				SessionReconnectResultSchema,
			);
			if (pending !== attempt || !active()) return;
			if (result.state === 'confirm-host') {
				stopped.value = true;
				phase.value = 'failed';
				host.value = result;
			}
			// A fresh WebSocket snapshot confirms which shell actually owns the tab.
		} catch (cause) {
			if (pending !== attempt || !active()) return;
			const code = terminalErrorCode(cause);
			failure.value = code;
			phase.value = 'failed';
			if (manual || !retryable(cause)) stopped.value = true;
		} finally {
			if (pending === attempt) {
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

	function confirm(connections: ConnectionsClientApi | undefined) {
		const confirmation = host.value;
		if (!confirmation || !active() || !connections) return;
		trust = connections.acceptHost(trust, confirmation);
		host.value = undefined;
		retry();
	}

	watch(
		[transport.sshLost, transport.attached, enabled, available],
		([lost, attached, selected, reachable], [, , , wasReachable]) => {
			if (!lost) {
				clear();
				attempts = 0;
				stopped.value = false;
				failure.value = undefined;
				phase.value = 'idle';
				return;
			}
			if (reachable && wasReachable === false && !stopped.value && attempts === retryDelays.length) attempts = 0;
			if (!attached || !selected) {
				if (host.value) stopped.value = true;
				clear();
				phase.value = 'failed';
			} else if (!reachable) {
				clearTimer();
				if (pending && !pending.manual) {
					attempts--;
					abortDial();
					phase.value = 'failed';
				} else if (phase.value === 'waiting') phase.value = 'failed';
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
