import { onScopeDispose, shallowRef, ref, watch } from 'vue';
import { useDocumentVisibility } from '@vueuse/core';
import type { PluginContextApi, PluginWsClientOptions } from 'nexus-terminal/browser';
import type { ErrorDetail } from '../../../../../shared/browser/workspace/workspace-diagnostic-types.js';
import { emptyStatusHistory, appendStatusHistory } from './status-history';
import { StatusEventSchema, type ServerStatus } from '../../shared/workspace-status-types';

export function useServerStatus(props: { ctx: PluginContextApi; sessionId: string; enabled: boolean }) {
	const current = shallowRef<ServerStatus>();
	const history = shallowRef(emptyStatusHistory());
	const error = shallowRef<ErrorDetail>();
	let sequence = 0;
	const available = ref(false);
	const loading = ref(false);
	const visibility = useDocumentVisibility();
	let stream: ReturnType<typeof props.ctx.app.ws.connect> | undefined;
	let generation = 0;

	function stop() {
		generation++;
		sequence++;
		stream?.close();
		stream = undefined;
		available.value = false;
		loading.value = false;
	}

	watch(
		() => [props.sessionId, props.enabled && visibility.value === 'visible'] as const,
		([, active]) => {
			stop();
			if (!active) return;
			const token = generation;
			loading.value = true;
			error.value = undefined;

			function failed() {
				if (token !== generation) return;
				loading.value = false;
				available.value = false;
				error.value ??= { source: 'workspace', operation: 'status', code: 'WORKSPACE_STATUS_UNAVAILABLE' };
			}

			const options: PluginWsClientOptions = {
				autoReconnect: {
					retries: 5,
					delay: 1500,
					onFailed: failed,
				},

				onDisconnected() {
					if (token === generation) {
						available.value = false;
						loading.value = !error.value;
						sequence++;
					}
				},

				onMessage(_socket, event) {
					if (token !== generation) return;
					let parsed;
					try {
						parsed = StatusEventSchema.safeParse(JSON.parse(event.data));
					} catch {
						return;
					}
					if (!parsed.success) return;
					const message = parsed.data;
					loading.value = false;
					if (message.type === 'error') {
						sequence++;
						error.value = message.error;
						available.value = false;
						return;
					}
					available.value = true;
					current.value = message.sample;
					error.value = undefined;
					history.value = appendStatusHistory(history.value, message.sample, ++sequence);
				},
			};
			try {
				stream = props.ctx.app.ws.connect('/status?sessionId=' + encodeURIComponent(props.sessionId), options);
			} catch {
				failed();
			}
		},
		{ immediate: true },
	);
	onScopeDispose(stop);
	return { current, history, available, loading, error };
}
