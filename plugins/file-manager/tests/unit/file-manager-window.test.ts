import { randomUUID } from 'node:crypto';
import type { PluginContextApi, PluginWindowApi, PluginWsClientOptions } from 'nexus-terminal/browser';
import { shallowRef } from 'vue';
import { expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { FileManagerWindow } from '../../src/browser/file-manager-window.js';
import { FilePreferences } from '../../src/browser/file-preferences.js';
import type { FileManagerFile } from '../../src/browser/file-document-types.js';

function fixture() {
	const session = { id: randomUUID(), connectionId: randomUUID(), name: 'File test' };
	const opened = { result: { state: 'opened', session } };
	const dial = vi.fn(async () => opened);
	const release = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
	const report = vi.fn();
	const pending = new AbortController();
	const sockets: PluginWsClientOptions[] = [];

	const json = async (_path: string, schema: z.ZodType, options: RequestInit) =>
		schema.parse(options.method === 'DELETE' ? await release() : await dial());

	const request = vi.fn(
		async (_path: string, _options: RequestInit) => new Response('hello', { headers: { 'content-length': '5' } }),
	);
	const ctx = {
		signal: new AbortController().signal,
		app: {
			http: { json, request },
			log: { report },
			ws: {
				connect(path: string, options: PluginWsClientOptions) {
					if (path.startsWith('/file-session?')) sockets.push(options);
					return { close: vi.fn() };
				},
			},
		},
	} as unknown as PluginContextApi;
	const view = { signal: new AbortController().signal } as PluginWindowApi;
	const preferences = new FilePreferences(ctx);
	preferences.loaded.value = true;
	const preview = vi.fn<(file: FileManagerFile) => boolean>().mockReturnValue(true);
	const window = new FileManagerWindow(ctx, view, pending.signal, preferences, preview, shallowRef());
	const peer = {} as WebSocket;

	async function connect() {
		window.openSession('tab', session.connectionId);
		await vi.waitFor(() => expect(sockets).toHaveLength(1));
		sockets[0].onConnected?.(peer);
	}

	return { window, session, opened, dial, release, report, pending, sockets, request, preview, peer, connect };
}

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
	try {
		await f.connect();
		const entry = { kind: 'file', name: 'readme', path: '/readme', size: 5, modifiedAt: 0, mode: 0o644 } as const;
		expect(f.window.openFile('tab', f.session.id, entry, 'reuse')).toBe(true);
		const [[file]] = f.preview.mock.calls;
		expect(file).toMatchObject({ connectionName: f.session.name, path: entry.path, sessionId: f.session.id });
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
