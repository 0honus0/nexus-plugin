import { computed, onScopeDispose, ref } from 'vue';
import type { ScreenCheckpoint } from './terminal/terminal-checkpoint';
import type { z } from 'zod';
import type { PluginContextApi, PluginViewCloseEvent, PluginWsClientOptions } from 'nexus-terminal/browser';
import { TerminalControlSchema } from '../shared/workspace-types';

type Control = z.infer<typeof TerminalControlSchema>;

type LatencyReply = Extract<Control, { type: 'latency' }>;

type Output = Exclude<Control, LatencyReply> | { type: 'output'; data: Uint8Array };

type TerminalMessage = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number };

// terminal.rs accepts 65536 JSON bytes and 32768 UTF-16 units. Even if every
// unit needs a six-byte JSON escape, 8192 leaves room for the envelope.
const inputChunkUnits = 8192;
const reconnectCloseCode = 4000;
const detachGraceMs = 120_000;

/** Ignore transient dock sizes and fit both xterm and the remote PTY to the same grid. */
export function fitTerminalDimensions(dimensions: { cols: number; rows: number } | undefined) {
	if (!dimensions) return;
	const { cols, rows } = dimensions;
	if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 || rows < 3) return;
	return { cols: Math.min(cols, 500), rows: Math.min(rows, 200) };
}

/** The connection tab owns its attachment. Switching terminal/files never detaches SSH. */
export function useSessionTransport(
	ctx: PluginContextApi,
	id: string,
	viewSignal: AbortSignal,
	options?: { suspended: () => boolean; canReconnect: () => boolean; onAttached?: (id: string) => void },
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
	const latency = ref<{ clientMs: number; sshMs: number | null }>();
	let snapshot: Output | undefined;
	let paintedAttachment: string | undefined;
	let remoteGeneration = 0;
	const listeners = new Set<(message: Output) => void>();
	let stream: ReturnType<typeof ctx.app.ws.connect> | undefined;
	let revision = 0;
	let resuming = false;
	let exhausted = false;
	let reconnectUntil: number | undefined;
	let probeSequence = 0;
	let latencyProbe: { id: number; sentAt: number; timeout: ReturnType<typeof setTimeout> } | undefined;

	const close = () => stream?.close();

	function clearLatency() {
		clearTimeout(latencyProbe?.timeout);
		latencyProbe = undefined;
		latency.value = undefined;
	}

	function measureLatency() {
		if (signal.aborted || !attached.value || latencyProbe) return;
		const id = ++probeSequence;
		const sentAt = performance.now();
		if (!stream?.send(JSON.stringify({ type: 'latency', probe: id }), false)) return;
		latencyProbe = { id, sentAt, timeout: setTimeout(clearLatency, 5000) };
	}

	function acceptLatency(message: LatencyReply) {
		if (!latencyProbe || message.probe !== latencyProbe.id) return;
		const clientMs = Math.round(performance.now() - latencyProbe.sentAt);
		clearTimeout(latencyProbe.timeout);
		latencyProbe = undefined;
		latency.value = { clientMs, sshMs: message.sshMs };
	}

	function connect() {
		if (signal.aborted || stream || (options && !options.canReconnect())) return;
		resuming = options?.suspended() ?? false;
		exhausted = false;
		connecting.value = true;
		const attempt = ++revision;

		const isCurrent = () => !signal.aborted && attempt === revision;

		const url = '/terminal?sessionId=' + encodeURIComponent(id) + (resuming ? '&resume=1' : '');
		let failures = 0;
		let attachmentId: string | undefined;
		let rejected = false;

		const retryDelay = () =>
			reconnectUntil === undefined ? 1000 : Math.min(1000 * 2 ** Math.min(failures - 1, 3), 5000);

		const socketOptions: PluginWsClientOptions = {
			signal,
			autoReconnect: {
				retries: () => {
					if (
						rejected ||
						!isCurrent() ||
						(!resuming && options?.suspended()) ||
						(options && !options.canReconnect())
					)
						return false;
					failures++;
					return reconnectUntil === undefined
						? failures <= 5
						: performance.now() + retryDelay() < reconnectUntil;
				},

				delay: retryDelay,

				onFailed: () => {
					if (!isCurrent()) return;
					exhausted = true;
					connecting.value = false;
				},
			},

			onDisconnected(_ws, event) {
				if (!isCurrent()) return;
				// Another window may already have resumed this session. Do not queue a
				// retry that could reclaim it when the winner deliberately suspends.
				rejected = resuming && !attachmentId && event?.code === 1008;
				attachmentId = undefined;
				if (attached.value) reconnectUntil = performance.now() + detachGraceMs;
				clearLatency();
				attached.value = false;
				rendered.value = false;
				snapshot = undefined;
				connecting.value = !signal.aborted;
			},

			onMessage(_socket, event) {
				if (!isCurrent()) return;
				let message: Output | LatencyReply;
				try {
					message =
						event.data instanceof ArrayBuffer
							? { type: 'output', data: new Uint8Array(event.data) }
							: TerminalControlSchema.parse(JSON.parse(event.data));
				} catch {
					return;
				}
				if (message.type === 'latency') {
					acceptLatency(message);
					return;
				}
				if (message.type === 'snapshot') {
					// A replacement shell can send another snapshot on the same socket.
					// It cannot change which attachment this socket represents.
					if (attachmentId && attachmentId !== message.attachmentId) return;
					if (!attachmentId) {
						attachmentId = message.attachmentId;
						options?.onAttached?.(attachmentId);
					}
					clearLatency();
					failures = 0;
					reconnectUntil = undefined;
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
					clearLatency();
					if (!sshLost.value) generation.value++;
					snapshot = undefined;
					rendered.value = false;
					sshLost.value = true;
					terminalClosed.value = true;
				}
				for (const listener of listeners) listener(message);
			},
		};
		try {
			stream = ctx.app.ws.connect(url, socketOptions);
		} catch {
			if (!isCurrent()) return;
			connecting.value = false;
			ctx.app.log.report({ level: 'error', code: 'WORKSPACE_SESSION_DISCONNECTED', userVisible: true });
		}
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
		stream?.close(reconnectCloseCode);
		stream = undefined;
		reset();
		connect();
	}

	function reset() {
		clearLatency();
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
		latency,
		measureLatency,
		connect,
		recover,

		deferRelease(event: PluginViewCloseEvent) {
			// Keep the server's reconnect grace while the background task submits the presentation.
			const disconnect = () => {
				if (!event.defaultPrevented) stream?.close(reconnectCloseCode);
			};

			viewSignal.addEventListener('abort', disconnect, { once: true, signal: lifetime.signal });
			return () => viewSignal.removeEventListener('abort', disconnect);
		},

		ready(message: Output) {
			if (snapshot !== message || message.type !== 'snapshot') return;
			paintedAttachment = message.attachmentId;
			// Drop the serialized screen after painting instead of pinning its scrollback per tab.
			snapshot = undefined;
			rendered.value = true;
		},

		checkpoint(screen: ScreenCheckpoint) {
			if (
				signal.aborted ||
				!canInput.value ||
				paintedAttachment !== screen.attachmentId ||
				remoteGeneration !== screen.generation
			)
				return;
			const payload = JSON.stringify(screen);
			if (new TextEncoder().encode(payload).length <= 512 << 10) stream?.send(payload, false);
		},

		send(message: TerminalMessage) {
			if (signal.aborted || !canInput.value || !stream) return false;
			const generation = remoteGeneration;
			if (message.type === 'resize' || message.data.length <= inputChunkUnits)
				return stream.send(JSON.stringify({ ...message, generation }), false);

			const { data } = message;
			let start = 0;
			while (start < data.length) {
				let end = Math.min(start + inputChunkUnits, data.length);
				// Leave a surrogate pair together for the next JSON string.
				if (end < data.length && data.codePointAt(end - 1)! > 0xffff) end--;
				if (!stream.send(JSON.stringify({ type: 'input', data: data.slice(start, end), generation }), false))
					return false;
				start = end;
			}
			return true;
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
