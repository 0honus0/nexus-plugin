import { randomUUID } from 'node:crypto';
import type { ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
import type { PluginContextApi, PluginWindowApi, PluginWsClientOptions } from 'nexus-terminal/browser';
import { shallowRef } from 'vue';
import { expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { FileManagerWindow } from '../../src/browser/file-manager-window.js';
import { FileManagerResume } from '../../src/browser/file-manager-resume.js';
import { FilePreferences } from '../../src/browser/file-preferences.js';
import type { FileManagerFile } from '../../src/browser/file-document-types.js';

function fixture() {
	const session = { id: randomUUID(), connectionId: randomUUID(), name: 'File test' };
	const opened = { result: { state: 'opened', session } };
	const dial = vi.fn(async () => opened);
	const release = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
	const list = vi.fn(async (_signal: AbortSignal | null | undefined) => ({ items: [session] }));
	const report = vi.fn();
	const pending = new AbortController();
	const sockets: PluginWsClientOptions[] = [];
	const connectSocket = vi.fn((path: string, options: PluginWsClientOptions) => {
		if (path.startsWith('/file-session?')) sockets.push(options);
		return { close: vi.fn() };
	});

	const json = async (_path: string, schema: z.ZodType, options: RequestInit) => {
		if (options.method === 'GET') return schema.parse(await list(options.signal));
		return schema.parse(options.method === 'DELETE' ? await release() : await dial());
	};

	const request = vi.fn(
		async (_path: string, _options: RequestInit) => new Response('hello', { headers: { 'content-length': '5' } }),
	);
	let resume: (() => void | Promise<void>) | undefined;
	const lifecycle: PluginContextApi['app']['lifecycle'] = {
		state: shallowRef({ foreground: true, online: true }),

		onResume(listener, signal) {
			resume = listener;

			const stop = () => (resume = undefined);

			signal?.addEventListener('abort', stop, { once: true });
			return stop;
		},
	};
	const ctx = {
		signal: new AbortController().signal,
		app: {
			http: { json, request },
			lifecycle,
			log: { report },
			ws: { connect: connectSocket },
		},
	} as unknown as PluginContextApi;
	const view = { signal: new AbortController().signal } as PluginWindowApi;
	const preferences = new FilePreferences(ctx);
	preferences.loaded.value = true;
	const preview = vi.fn<(file: FileManagerFile) => boolean>().mockReturnValue(true);
	const connections = shallowRef<ConnectionsClientApi>();
	const resuming = new FileManagerResume(ctx);

	const createWindow = () =>
		new FileManagerWindow(ctx, view, pending.signal, preferences, preview, connections, resuming);

	const window = createWindow();
	const peer = {} as WebSocket;

	async function connect() {
		window.openSession('tab', session.connectionId);
		await vi.waitFor(() => expect(sockets).toHaveLength(1));
		sockets[0].onConnected?.(peer);
	}

	return {
		window,
		session,
		opened,
		dial,
		list,
		release,
		report,
		pending,
		sockets,
		request,
		preview,
		connections,
		peer,
		connect,
		connectSocket,
		createWindow,

		resume: () => resume?.(),
	};
}

it('reattaches a live SFTP session after a background disconnect', async () => {
	const f = fixture();
	try {
		await f.connect();
		f.sockets[0].onDisconnected?.(f.peer, new CloseEvent('close', { code: 1006 }));
		await f.resume();
		expect(f.sockets).toHaveLength(2);
		f.sockets[1].onConnected?.(f.peer);
		f.sockets[0].onDisconnected?.(f.peer, new CloseEvent('close', { code: 1006 }));
		expect(f.window.get('tab')).toMatchObject({ state: 'connected', session: f.session });
		expect(f.dial).toHaveBeenCalledOnce();
		expect(f.release).not.toHaveBeenCalled();
	} finally {
		await f.window.dispose();
	}
});

it('shares one resume read across windows and keeps it alive when one window closes', async () => {
	const f = fixture();
	const other = f.createWindow();
	const session = { ...f.session, id: randomUUID() };
	const pending = Promise.withResolvers<{ items: (typeof f.session)[] }>();
	try {
		await f.connect();
		f.dial.mockResolvedValueOnce({ result: { ...f.opened.result, session } });
		other.openSession('tab', session.connectionId);
		await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
		f.sockets[1].onConnected?.(f.peer);
		for (const socket of f.sockets) socket.onDisconnected?.(f.peer, new CloseEvent('close', { code: 1006 }));
		f.list.mockReturnValueOnce(pending.promise);
		const resumed = f.resume();
		expect(f.list).toHaveBeenCalledOnce();
		await f.window.dispose();
		expect(f.list.mock.calls[0][0]?.aborted).toBe(false);
		pending.resolve({ items: [session] });
		await resumed;
		expect(f.sockets).toHaveLength(3);
		f.sockets[2].onConnected?.(f.peer);
		expect(other.get('tab')).toMatchObject({ state: 'connected', session });
		expect(f.dial).toHaveBeenCalledTimes(2);
	} finally {
		pending.resolve({ items: [session] });
		await Promise.all([f.window.dispose(), other.dispose()]);
	}
});

it('uses the latest SFTP session check when the browser returns twice', async () => {
	const f = fixture();
	const delayed = Promise.withResolvers<{ items: (typeof f.session)[] }>();
	try {
		await f.connect();
		f.sockets[0].onDisconnected?.(f.peer, new CloseEvent('close', { code: 1006 }));
		f.list.mockReturnValueOnce(delayed.promise);
		const earlier = f.resume();
		await f.resume();
		expect(f.list).toHaveBeenCalledTimes(2);
		expect(f.list.mock.calls[0][0]?.aborted).toBe(true);
		expect(f.sockets).toHaveLength(2);
		f.sockets[1].onConnected?.(f.peer);
		delayed.resolve({ items: [] });
		await earlier;
		expect(f.window.get('tab')).toMatchObject({ state: 'connected', session: f.session });
		expect(f.dial).toHaveBeenCalledOnce();
		expect(f.release).not.toHaveBeenCalled();
	} finally {
		delayed.resolve({ items: [] });
		await f.window.dispose();
	}
});

it('keeps a session retryable if attaching its socket on resume throws', async () => {
	const f = fixture();
	try {
		await f.connect();
		f.sockets[0].onDisconnected?.(f.peer, new CloseEvent('close', { code: 1006 }));
		f.connectSocket.mockImplementationOnce(() => {
			throw new Error('socket unavailable');
		});
		await expect(f.resume()).rejects.toThrow('socket unavailable');
		expect(f.window.get('tab')).toMatchObject({ state: 'disconnected', session: f.session });
		await f.resume();
		f.sockets[1].onConnected?.(f.peer);
		expect(f.window.get('tab')).toMatchObject({ state: 'connected', session: f.session });
		expect(f.dial).toHaveBeenCalledOnce();
	} finally {
		await f.window.dispose();
	}
});

it('waits for the failed attachment to release its session before retrying', async () => {
	const f = fixture();
	const releasing = Promise.withResolvers<void>();
	try {
		f.release.mockReturnValueOnce(releasing.promise);
		f.connectSocket.mockImplementationOnce(() => {
			throw new Error('socket unavailable');
		});
		f.window.openSession('tab', f.session.connectionId);
		await vi.waitFor(() => expect(f.release).toHaveBeenCalledOnce());
		const retry = f.window.retry('tab');
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(f.dial).toHaveBeenCalledOnce();
		releasing.resolve();
		await retry;
		expect(f.dial).toHaveBeenCalledTimes(2);
	} finally {
		releasing.resolve();
		await f.window.dispose();
	}
});

it('reopens an expired SFTP session and preserves the tab directory', async () => {
	const f = fixture();
	try {
		await f.connect();
		f.window.get('tab')!.directory.value = '/last';
		const replacement = { ...f.session, id: randomUUID() };
		f.list.mockResolvedValueOnce({ items: [] });
		f.dial.mockResolvedValueOnce({ result: { ...f.opened.result, session: replacement } });
		await f.resume();
		await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
		f.sockets[1].onConnected?.(f.peer);
		expect(f.window.get('tab')).toMatchObject({ state: 'connected', session: replacement });
		expect(f.window.get('tab')!.directory.value).toBe('/last');
		expect(f.release).toHaveBeenCalledOnce();
	} finally {
		await f.window.dispose();
	}
});

it('does not reopen a closed owner when the old session finishes releasing', async () => {
	const f = fixture();
	try {
		await f.connect();
		f.window.setPanelBusy('tab', f.session.id, true);
		f.window.setPanelBusy('tab', 'retired-session', false);
		expect(f.window.hasPendingOperations()).toBe(true);
		expect(f.window.hasPendingOperations('tab')).toBe(true);
		expect(f.window.hasPendingOperations('another-tab')).toBe(false);
		f.sockets[0].onDisconnected?.(f.peer, new CloseEvent('close', { code: 1006 }));
		const releasing = Promise.withResolvers<void>();
		f.release.mockReturnValueOnce(releasing.promise);
		const retry = f.window.retry('tab');
		expect(f.window.get('tab')?.state).toBe('opening');
		await f.window.closeSession('tab');
		releasing.resolve();
		await retry;
		expect(f.window.get('tab')).toBeUndefined();
		expect(f.window.hasPendingOperations()).toBe(false);
		expect(f.dial).toHaveBeenCalledOnce();
		expect(f.release).toHaveBeenCalledOnce();
		expect(f.report).not.toHaveBeenCalled();
	} finally {
		await f.window.dispose();
	}
});

it('releases a late successful dial when the consumer binding has ended', async () => {
	const f = fixture();
	try {
		const dialing = Promise.withResolvers<typeof f.opened>();
		f.dial.mockReturnValueOnce(dialing.promise);
		f.window.openSession('tab', f.session.connectionId);
		await vi.waitFor(() => expect(f.dial).toHaveBeenCalledOnce());
		f.pending.abort();
		dialing.resolve(f.opened);
		await f.window.get('tab')?.opening;
		expect(f.release).toHaveBeenCalledOnce();
		expect(f.sockets).toEqual([]);
		expect(f.report).not.toHaveBeenCalled();
	} finally {
		await f.window.dispose();
	}
});

it('keeps preview operations attached to the file session and cancels them when the owner closes', async () => {
	const f = fixture();
	const host = '192.0.2.10';
	f.connections.value = {
		catalog: shallowRef({ connections: [{ id: f.session.connectionId, host, port: 22 }] }),
	} as unknown as ConnectionsClientApi;
	try {
		await f.connect();
		const entry = { kind: 'file', name: 'readme', path: '/readme', size: 5, modifiedAt: 0, mode: 0o644 } as const;
		expect(f.window.openFile('tab', f.session.id, entry, 'reuse')).toBe(true);
		const [[file]] = f.preview.mock.calls;
		expect(file).toMatchObject({ serverLabel: host, path: entry.path, sessionId: f.session.id });
		const editorSignal = new AbortController().signal;
		expect(new TextDecoder().decode(await file.read(100, editorSignal))).toBe('hello');
		const [, options] = f.request.mock.calls[0];
		expect(options.signal?.aborted).toBe(false);
		await f.window.closeSession('tab');
		expect(options.signal?.aborted).toBe(true);
		expect(f.window.openFile('tab', f.session.id, entry, 'reuse')).toBe(false);
	} finally {
		await f.window.dispose();
	}
});
