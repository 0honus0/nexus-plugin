import { effectScope } from 'vue';
import { expect, it, vi } from 'vitest';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { useSessionTransport } from '../src/browser/use-session-transport';

it('owns the terminal attachment for the pane lifetime and ignores callbacks after disposal', () => {
	const scope = effectScope();
	const owner = new AbortController();
	const close = vi.fn();
	const send = vi.fn(() => true);
	let callbacks!: {
		signal: AbortSignal;
		onDisconnected(): void;
		onMessage(socket: unknown, event: { data: string }): void;
	};
	const connect = vi.fn((_path, options: typeof callbacks) => {
		callbacks = options;
		return { close, send };
	});
	const transport = scope.run(() =>
		useSessionTransport(
			{ signal: owner.signal, app: { ws: { connect } } } as unknown as PluginContextApi,
			'fixture',
			owner.signal,
		),
	)!;
	const listener = vi.fn();
	transport.subscribe(listener);
	const snapshot = { type: 'snapshot', data: '', cols: 80, rows: 24, closed: false };
	callbacks.onMessage(null, { data: JSON.stringify(snapshot) });
	expect(transport.connected.value).toBe(false);
	const frame = { data: JSON.stringify({ ...snapshot, generation: 0 }) };
	callbacks.onMessage(null, frame);
	expect(transport.connected.value).toBe(true);
	scope.stop();
	expect(callbacks.signal.aborted).toBe(true);
	expect(owner.signal.aborted).toBe(false);
	callbacks.onDisconnected();
	callbacks.onMessage(null, frame);
	expect(transport.connected.value).toBe(false);
	expect(transport.connecting.value).toBe(false);
	expect(transport.send({ type: 'input', data: 'fixture' })).toBe(false);
	expect(send).not.toHaveBeenCalled();
	expect(listener).toHaveBeenCalledOnce();
});

it('opens one explicit resume after foregrounding and waits for its snapshot even if state arrives first', () => {
	const scope = effectScope();
	const owner = new AbortController();
	let suspended = false;
	let foreground = true;
	const attempts: {
		path: string;
		close: ReturnType<typeof vi.fn>;
		options: {
			autoReconnect: { retries(): boolean; onFailed(): void };
			onDisconnected(): void;
			onMessage(socket: unknown, event: { data: string }): void;
		};
	}[] = [];

	const connect = (path: string, options: (typeof attempts)[number]['options']) => {
		const close = vi.fn();
		attempts.push({ path, options, close });
		return { close, send: vi.fn() };
	};

	const transport = scope.run(() =>
		useSessionTransport(
			{ signal: owner.signal, app: { ws: { connect } } } as unknown as PluginContextApi,
			'fixture',
			owner.signal,
			{
				suspended: () => suspended,

				canReconnect: () => foreground,
			},
		),
	)!;
	try {
		const receive = vi.fn();
		transport.subscribe(receive);
		const initial = attempts[0];
		foreground = false;
		initial.options.onDisconnected();
		expect(initial.options.autoReconnect.retries()).toBe(false);
		initial.options.autoReconnect.onFailed();
		suspended = true;
		transport.recover();
		expect(attempts).toHaveLength(1);

		foreground = true;
		transport.recover();
		const resume = attempts[1];
		expect(resume.path).toContain('&resume=1');
		expect(initial.close).toHaveBeenCalledWith(4000);
		suspended = false;
		transport.recover();
		expect(attempts).toHaveLength(2);
		const frame = {
			data: JSON.stringify({ type: 'snapshot', data: '', cols: 80, rows: 24, closed: false, generation: 0 }),
		};
		initial.options.onMessage(null, frame);
		expect(receive).not.toHaveBeenCalled();
		resume.options.onMessage(null, frame);
		expect(receive).toHaveBeenCalledOnce();
		expect(transport.connected.value).toBe(true);
	} finally {
		scope.stop();
	}
});
