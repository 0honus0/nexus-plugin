import { computed, onScopeDispose, ref } from 'vue';
import type { z } from 'zod';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { TerminalControlSchema } from '../shared/workspace-types';
type Output = z.infer<typeof TerminalControlSchema> | { type: 'output'; data: Uint8Array };

/** The connection tab owns its attachment. Switching terminal/files never detaches SSH. */
export function useSessionTransport(
	ctx: PluginContextApi,
	id: string,
	viewSignal: AbortSignal,
	options?: { suspended: () => boolean; canReconnect: () => boolean },
) {
	const lifetime = new AbortController();
	const signal = AbortSignal.any([viewSignal, ctx.signal, lifetime.signal]);
	const attached = ref(false),
		connecting = ref(!signal.aborted),
		terminalClosed = ref(false),
		sshLost = ref(false),
		generation = ref(0),
		rendered = ref(false);
	const connected = computed(() => attached.value && !sshLost.value);
	const canInput = computed(() => connected.value && !terminalClosed.value && rendered.value);
	let snapshot: Output | undefined;
	let remoteGeneration = 0;
	const listeners = new Set<(message: Output) => void>();
	let stream: ReturnType<typeof ctx.app.ws.connect> | undefined;
	let revision = 0;
	let resuming = false;
	let exhausted = false;

	const close = () => stream?.close();

	function connect() {
		if (signal.aborted || stream) return;
		resuming = options?.suspended() ?? false;
		if (resuming && !options?.canReconnect()) return;
		exhausted = false;
		connecting.value = true;
		const attempt = ++revision;

		const isCurrent = () => !signal.aborted && attempt === revision;

		const url = '/terminal?sessionId=' + encodeURIComponent(id) + (resuming ? '&resume=1' : '');
		let failures = 0;
		stream = ctx.app.ws.connect(url, {
			signal,
			autoReconnect: {
				retries: () =>
					isCurrent() &&
					(resuming || !options?.suspended()) &&
					(options?.canReconnect() ?? true) &&
					++failures <= 5,

				delay: 1000,

				onFailed: () => {
					if (!isCurrent()) return;
					exhausted = true;
					connecting.value = false;
				},
			},

			onConnected(socket) {
				if (!isCurrent()) return;
				socket.binaryType = 'arraybuffer';
			},

			onDisconnected() {
				if (!isCurrent()) return;
				attached.value = false;
				rendered.value = false;
				snapshot = undefined;
				connecting.value = !signal.aborted;
			},

			onMessage(_socket, event) {
				if (!isCurrent()) return;
				let message: Output;
				try {
					message =
						event.data instanceof ArrayBuffer
							? { type: 'output', data: new Uint8Array(event.data) }
							: TerminalControlSchema.parse(JSON.parse(event.data));
				} catch {
					return;
				}
				if (message.type === 'snapshot') {
					failures = 0;
					snapshot = message;
					rendered.value = false;
					const next = message.generation;
					if (!sshLost.value && (message.lost || next !== remoteGeneration)) generation.value++;
					remoteGeneration = next;
					sshLost.value = message.lost === true;
					attached.value = true;
					connecting.value = false;
					terminalClosed.value = message.closed;
				}
				if (message.type === 'closed') terminalClosed.value = true;
				if (message.type === 'ssh-lost') {
					if (!sshLost.value) generation.value++;
					snapshot = undefined;
					rendered.value = false;
					sshLost.value = true;
					terminalClosed.value = true;
				}
				for (const listener of listeners) listener(message);
			},
		});
	}

	function recover() {
		if (
			signal.aborted ||
			attached.value ||
			!listeners.size ||
			!options?.canReconnect() ||
			(stream && !exhausted && (resuming || !options.suspended()))
		)
			return;
		revision++;
		stream?.close(4000);
		stream = undefined;
		reset();
		connect();
	}

	function reset() {
		attached.value = false;
		rendered.value = false;
		snapshot = undefined;
		connecting.value = false;
	}

	signal.addEventListener('abort', reset, { once: true });
	onScopeDispose(() => {
		lifetime.abort();
		close();
		listeners.clear();
	});
	return {
		connected,
		attached,
		connecting,
		terminalClosed,
		sshLost,
		generation,
		canInput,
		connect,
		recover,

		ready(message: Output) {
			if (snapshot === message) rendered.value = true;
		},

		send(message: Record<string, unknown>) {
			if (signal.aborted || !canInput.value) return false;
			return stream?.send(JSON.stringify({ ...message, generation: remoteGeneration }), false) ?? false;
		},

		subscribe(listener: (message: Output) => void) {
			if (signal.aborted) return () => {};
			listeners.add(listener);
			// Attach only after the terminal consumer is listening: dock anchors mount asynchronously.
			connect();
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

export type SessionTransport = ReturnType<typeof useSessionTransport>;
