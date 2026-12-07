import { effectScope, ref } from 'vue';
import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { SessionInfo } from '../src/shared/workspace-types';
import { useWorkspaceSessions } from '../src/browser/use-workspace-sessions';

const lifecycle = { state: ref({ foreground: true, online: true }) };

it.each(['dependency', 'view'] as const)('cancels connection navigation on %s abort', (owner) => {
	const dependency = new AbortController();
	const view = new AbortController();
	const connection = { id: randomUUID(), type: 'ssh', tags: ['fixture'] };
	const loaded = ref(true);
	const catalog = ref({ connections: [connection] });
	const openEditor = vi.fn(async (_id: string, _signal: AbortSignal) => {});

	function assertLive() {
		dependency.signal.throwIfAborted();
	}

	const client = {
		get loaded() {
			assertLive();
			return loaded;
		},

		get catalog() {
			assertLive();
			return catalog;
		},

		async refresh() {},

		openEditor,
	};
	const dispose = new Set<() => void>();
	const scope = effectScope();
	const model = scope.run(() =>
		useWorkspaceSessions({
			ctx: {
				signal: new AbortController().signal,
				app: { lifecycle, state: { subscribe: () => () => {} }, log: { report: vi.fn() } },

				use(_selection: unknown, bind: (context: object) => void) {
					bind({
						signal: dependency.signal,
						plugin: { connections: client },
						onDispose: dispose.add.bind(dispose),
					});
					return () => {};
				},
			} as unknown as PluginContextApi,
			view: {
				signal: view.signal,

				onBeforeClose: () => () => {},

				onDispose: () => () => {},
			} as unknown as PluginWindowApi,
		}),
	)!;

	try {
		expect(model.connectionsLoaded.value).toBe(true);
		expect(model.savedConnections.value).toEqual([connection]);
		model.start(connection.id);
		expect(openEditor).toHaveBeenCalledOnce();
		const [id, signal] = openEditor.mock.calls[0]!;
		expect(id).toBe(connection.id);
		expect(signal.aborted).toBe(false);
		(owner === 'dependency' ? dependency : view).abort();
		expect(signal.aborted).toBe(true);
		expect(model.connections.value).toBeUndefined();
		expect(model.connectionsLoaded.value).toBe(false);
		expect(model.savedConnections.value).toEqual([]);
	} finally {
		for (const cleanup of dispose) cleanup();
		scope.stop();
	}
});

it('cancels a connection and releases a late session without disturbing the next attempt', async () => {
	const scope = effectScope();
	const connection = { id: randomUUID(), type: 'ssh', credentialId: randomUUID(), tags: [] };
	const abandoned: SessionInfo = {
		id: randomUUID(),
		connectionId: connection.id,
		name: 'Fixture',
		state: 'disconnected',
		markedForSuspend: false,
		terminal: 'running',
		createdAt: 1,
	};
	const next = { ...abandoned, id: randomUUID() };
	const firstReply = Promise.withResolvers<unknown>();
	const nextReply = Promise.withResolvers<unknown>();
	const json = vi
		.fn<(path: string, schema: unknown, options: RequestInit) => Promise<unknown>>()
		.mockReturnValueOnce(firstReply.promise)
		.mockReturnValueOnce(nextReply.promise)
		.mockResolvedValue(undefined);
	const report = vi.fn();
	const dependency = new AbortController();
	const model = scope.run(() =>
		useWorkspaceSessions({
			ctx: {
				signal: new AbortController().signal,
				app: { lifecycle, state: { subscribe: () => () => {} }, http: { json }, log: { report } },

				use(_selection: unknown, bind: (context: object) => void) {
					bind({
						signal: dependency.signal,
						plugin: { connections: { loaded: ref(true), catalog: ref({ connections: [connection] }) } },

						onDispose() {},
					});
					return () => {};
				},
			} as unknown as PluginContextApi,
			view: {
				signal: new AbortController().signal,

				onBeforeClose: () => () => {},
			} as unknown as PluginWindowApi,
		}),
	)!;

	try {
		model.start(connection.id);
		expect(model.connecting.value).toBe(true);
		const firstSignal = json.mock.calls[0]![2].signal;
		expect(firstSignal?.aborted).toBe(false);
		model.cancelConnect();
		expect(firstSignal?.aborted).toBe(true);
		expect(model.connecting.value).toBe(false);
		expect(model.selected.value).toBe('');

		model.start(connection.id);
		firstReply.resolve({ result: { state: 'created', session: abandoned } });
		await vi.waitFor(() =>
			expect(json).toHaveBeenCalledWith(
				'sessions/' + abandoned.id + '/release',
				expect.anything(),
				expect.objectContaining({ method: 'POST', signal: expect.objectContaining({ aborted: false }) }),
			),
		);
		expect(model.connecting.value).toBe(true);
		expect(model.tabs.value).toEqual([]);

		nextReply.resolve({ result: { state: 'created', session: next } });
		await vi.waitFor(() => expect(model.tabs.value).toEqual([next]));
		expect(model.connecting.value).toBe(false);
		expect(report).not.toHaveBeenCalled();
	} finally {
		scope.stop();
	}
});

it('confirms removal and transfers, then releases marked tabs in the background on disposal', async () => {
	const scope = effectScope();
	const hasPendingFiles = vi.fn(() => false);
	const owner = new AbortController();
	const view = new AbortController();
	const disposals = new Set<() => void>();
	const tasks: Promise<unknown>[] = [];
	let decision = Promise.withResolvers<boolean>();
	const suspended: SessionInfo = {
		id: randomUUID(),
		connectionId: randomUUID(),
		name: 'Suspended',
		state: 'suspended',
		markedForSuspend: true,
		terminal: 'running',
		createdAt: 1,
	};
	let update!: (value: { items: SessionInfo[] }) => void;
	let beforeClose!: (event: { preventDefault(): void }) => Promise<void>;
	const json = vi.fn(async (path: string) => {
		if (path.endsWith('/suspended')) update({ items: [] });
		return {};
	});
	const model = scope.run(() =>
		useWorkspaceSessions({
			hasPendingFiles,
			ctx: {
				signal: owner.signal,
				app: {
					lifecycle,
					tasks: {
						background(_name: string, work: (signal: AbortSignal) => Promise<unknown>) {
							tasks.push(work(owner.signal));
						},
					},
					state: {
						subscribe: (_topic: string, _schema: unknown, observer: { updated: typeof update }) => {
							update = observer.updated;
							return () => {};
						},
					},
					http: { json },
					log: { report: vi.fn() },
				},

				use: () => () => {},
			} as unknown as PluginContextApi,
			view: {
				signal: view.signal,

				requestClose: () => decision.promise,

				onDispose: (cleanup: () => void) => {
					disposals.add(cleanup);
					return () => disposals.delete(cleanup);
				},

				onBeforeClose: (fn: typeof beforeClose) => {
					beforeClose = fn;
					return () => {};
				},
			} as unknown as PluginWindowApi,
		}),
	)!;
	try {
		update({ items: [suspended] });
		model.requestCloseSuspended(suspended.id);
		expect(model.suspendedClose.value?.id).toBe(suspended.id);
		expect(json).not.toHaveBeenCalled();
		model.cancelCloseSuspended();
		expect(model.suspendedClose.value).toBeUndefined();
		expect(json).not.toHaveBeenCalled();
		model.requestCloseSuspended(suspended.id);
		await model.confirmCloseSuspended();
		expect(json).toHaveBeenCalledWith(
			'sessions/' + suspended.id + '/suspended',
			expect.anything(),
			expect.objectContaining({ method: 'DELETE' }),
		);
		expect(model.suspended.value).toEqual([]);
		update({ items: [suspended] });
		model.add(suspended);
		update({ items: [suspended] });
		expect(model.tabs.value).toHaveLength(1);
		expect(model.suspended.value).toEqual([]);
		update({ items: [{ ...suspended, state: 'attached' }] });
		hasPendingFiles.mockReturnValueOnce(true);
		const canceled = { preventDefault: vi.fn() };
		const closing = beforeClose(canceled);
		expect(model.confirmOpen.value).toBe(true);
		model.answer(false);
		await closing;
		expect(canceled.preventDefault).toHaveBeenCalledOnce();
		expect(model.tabs.value).toHaveLength(1);
		expect(hasPendingFiles).toHaveBeenCalledWith(undefined);
		expect(disposals.size).toBe(0);
		const event = { preventDefault: vi.fn() };
		json.mockClear();
		await beforeClose(event);
		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(json).not.toHaveBeenCalled();
		expect(disposals.size).toBe(1);
		decision.resolve(false);
		await decision.promise;
		expect(disposals.size).toBe(0);

		// A subsequent ordinary attached tab closes through its WebSocket.
		update({ items: [] });

		const attached: SessionInfo = {
			...suspended,
			id: randomUUID(),
			state: 'attached',
			attachmentId: randomUUID(),
			markedForSuspend: false,
		};
		update({ items: [attached] });
		model.add(attached);
		json.mockClear();
		await beforeClose(event);
		expect(json).not.toHaveBeenCalled();
		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(disposals.size).toBe(0);

		const marked = { ...suspended, state: 'attached' as const, attachmentId: randomUUID() };
		model.add(marked);
		decision = Promise.withResolvers<boolean>();
		const release = Promise.withResolvers<Record<string, never>>();
		json.mockImplementationOnce(() => release.promise);
		await beforeClose(event);
		expect(json).not.toHaveBeenCalled();
		view.abort();
		for (const dispose of disposals) dispose();
		decision.resolve(true);
		expect(json).toHaveBeenCalledExactlyOnceWith(
			'sessions/' + marked.id + '/release',
			expect.anything(),
			expect.objectContaining({
				method: 'POST',
				signal: owner.signal,
				body: JSON.stringify({ attachmentId: marked.attachmentId }),
			}),
		);
		release.resolve({});
		await Promise.all(tasks);
		expect(event.preventDefault).not.toHaveBeenCalled();
	} finally {
		scope.stop();
	}
});

it('applies the confirmed suspend mark without waiting for a state frame, preserving newer session metadata', async () => {
	const scope = effectScope();
	const session: SessionInfo = {
		id: randomUUID(),
		connectionId: randomUUID(),
		name: 'Attached',
		state: 'attached',
		markedForSuspend: false,
		terminal: 'running',
		createdAt: 1,
	};
	let update!: (value: { items: SessionInfo[] }) => void;
	const report = vi.fn();
	const json = vi.fn();
	const model = scope.run(() =>
		useWorkspaceSessions({
			ctx: {
				signal: new AbortController().signal,
				app: {
					lifecycle,
					state: {
						subscribe: (_topic: string, _schema: unknown, observer: { updated: typeof update }) => {
							update = observer.updated;
							return () => {};
						},
					},
					http: { json },
					log: { report },
				},

				use: () => () => {},
			} as unknown as PluginContextApi,
			view: {
				signal: new AbortController().signal,

				onBeforeClose: () => () => {},
			} as unknown as PluginWindowApi,
		}),
	)!;
	try {
		update({ items: [session] });
		model.add(session);
		const marked = Promise.withResolvers<SessionInfo>();
		json.mockReturnValueOnce(marked.promise);
		const marking = model.toggleSuspend(session.id);
		expect(model.marking.value).toBe(session.id);
		expect(model.tabs.value[0]?.markedForSuspend).toBe(false);
		update({ items: [{ ...session, name: 'Updated' }] });
		marked.resolve({ ...session, markedForSuspend: true });
		await marking;
		expect(model.tabs.value[0]).toMatchObject({ markedForSuspend: true, name: 'Updated' });
		expect(model.marking.value).toBeUndefined();
		json.mockRejectedValueOnce(new Error('fixture request failure'));
		await model.toggleSuspend(session.id);
		expect(model.tabs.value[0]?.markedForSuspend).toBe(true);
		expect(report).toHaveBeenCalledOnce();
		json.mockResolvedValueOnce({ ...session, markedForSuspend: false });
		await model.toggleSuspend(session.id);
		expect(model.tabs.value[0]).toMatchObject({ markedForSuspend: false, name: 'Updated' });
		expect(JSON.parse(json.mock.calls[2]![2].body)).toEqual({ marked: false });
		const retired = Promise.withResolvers<SessionInfo>();
		json.mockReturnValueOnce(retired.promise);
		const pending = model.toggleSuspend(session.id);
		update({ items: [] });
		retired.resolve({ ...session, markedForSuspend: true });
		await pending;
		expect(model.tabs.value).toEqual([]);
	} finally {
		scope.stop();
	}
});
