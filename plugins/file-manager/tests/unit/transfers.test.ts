import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ref } from 'vue';
import { WorkspaceTransfers } from '../../src/node/workspace-transfers';
import { WorkspaceError } from '../../src/node/workspace-error';
import { TransferEventSchema } from '../../src/shared/workspace-transfer-types';
import { selectDownloadRange } from '../../src/node/workspace-download-range';
import { FileManagerI18n } from '../../src/browser/file-manager-i18n';
import { transferDisplayState, transferFileTree, transferRoute } from '../../src/browser/transfers/transfer-view';

const input = () => ({
	kind: 'copy' as const,
	label: 'file',
	source: 'A',
	destination: 'B',
	sessionIds: [randomUUID()],
	paths: ['/file'],
	destinationPath: '/target',
});

it('publishes throttled validated deltas and snapshots; clearing history never removes active work', async () => {
	const service = new WorkspaceTransfers(new AbortController().signal);
	const changes: unknown[] = [];
	service.subscribe((event) => changes.push(event));
	let finish!: () => void;
	const task = service.start(input(), async (progress) => {
		progress.update({ state: 'transferring', totalBytes: 10, bytes: 5 });
		await new Promise<void>((resolve) => {
			finish = resolve;
		});
	});
	service.clear();
	expect(service.list()).toHaveLength(1);
	finish();
	await task.done;
	expect(TransferEventSchema.parse(changes.at(-1))).toMatchObject({
		type: 'changed',
		tasks: [{ id: task.task.id, state: 'completed' }],
	});
	expect(service.list()[0]).toMatchObject({ state: 'completed', bytes: 5 });
	service.clear();
	expect(service.list()).toEqual([]);
	await service.dispose();
});

it('coalesces completion events for files uploaded in one batch', async () => {
	vi.useFakeTimers();
	const service = new WorkspaceTransfers(new AbortController().signal);
	const received = vi.fn();
	service.subscribe(received);
	try {
		const batchId = randomUUID();
		const tasks = Array.from({ length: 3 }, () =>
			service.start({ ...input(), kind: 'upload', batchId }, async () => {}),
		);
		await Promise.all(tasks.map(({ done }) => done));
		expect(received).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(150);
		expect(received).toHaveBeenCalledOnce();
		expect(received.mock.calls[0]?.[0].tasks.map(({ state }: { state: string }) => state)).toEqual([
			'completed',
			'completed',
			'completed',
		]);
	} finally {
		await service.dispose();
		vi.useRealTimers();
	}
});

it('bounds execution, cancels queued jobs without running them, and waits for active cleanup', async () => {
	const service = new WorkspaceTransfers(new AbortController().signal);
	const blockers: (() => void)[] = [];
	const running = Array.from({ length: 4 }, () =>
		service.start(input(), async (progress) => {
			await new Promise<void>((resolve) =>
				progress.signal.addEventListener('abort', () => blockers.push(resolve), { once: true }),
			);
			progress.signal.throwIfAborted();
		}),
	);
	const spy = vi.fn(async () => {}),
		queued = service.start(input(), spy);
	service.cancel(queued.task.id);
	await expect(queued.done).rejects.toBeDefined();
	expect(spy).not.toHaveBeenCalled();
	const stopping = service.cancelSession(running[0].task.sessionIds[0]);
	let stopped = false;
	void stopping.then(() => {
		stopped = true;
	});
	await Promise.resolve();
	expect(stopped).toBe(false);
	blockers.shift()!();
	await stopping;
	for (const item of running.slice(1)) service.cancel(item.task.id);
	for (const unblock of blockers.splice(0)) unblock();
	await Promise.allSettled(running.map((item) => item.done));
	expect(service.list().every((task) => task.state === 'canceled')).toBe(true);
	await service.dispose();
});

it.each([
	['extract', 'committed', 'completed'],
	['extract', 'rolled back', 'canceled'],
	['extract', 'restore failed', 'unknown'],
	['extract', 'publication failed', 'failed'],
	['copy', 'committed', 'canceled'],
] as const)('classifies a %s task with a %s action as %s', async (kind, result, expected) => {
	const service = new WorkspaceTransfers(new AbortController().signal);
	const abort = new AbortController();
	const transfer = service.start(
		{ ...input(), kind },
		async (progress) => {
			if (result === 'publication failed') throw new Error('test publish failure');
			abort.abort();
			if (result === 'rolled back') progress.signal.throwIfAborted();
			if (result === 'restore failed')
				throw Object.assign(new Error(), { code: 'REMOTE_TOOLS_EXEC_OUTCOME_UNKNOWN' });
		},
		{ signal: abort.signal },
	);
	const [outcome] = await Promise.allSettled([transfer.done]);
	expect(outcome.status).toBe(expected === 'completed' ? 'fulfilled' : 'rejected');
	expect(service.list()[0]?.state).toBe(expected);
	await service.dispose();
});

it('retries with a new identity and fresh progress, and forbids retry of unknown outcomes', async () => {
	const service = new WorkspaceTransfers(new AbortController().signal);
	const work = vi.fn(async (_progress, overwrite) => {
		if (!overwrite) throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
	});
	const failed = service.start(input(), work, { retryable: true });
	await expect(failed.done).rejects.toBeDefined();
	const retried = service.retry(failed.task.id, true);
	expect(retried.id).not.toBe(failed.task.id);
	expect(retried.error).toBeUndefined();
	await vi.waitFor(() => expect(service.list().find((task) => task.id === retried.id)?.state).toBe('completed'));
	const unknown = service.start(
		input(),
		async () => {
			throw new WorkspaceError('WORKSPACE_TRANSFER_UNKNOWN');
		},
		{ retryable: true },
	);
	await expect(unknown.done).rejects.toBeDefined();
	expect(() => service.retry(unknown.task.id, false)).toThrow();
	await service.dispose();
});

it('selects byte ranges including suffixes and rejects invalid/unsatisfiable selections', () => {
	expect(selectDownloadRange(undefined, 10)).toBeNull();
	expect(selectDownloadRange('bytes=2-5', 10)).toEqual({ start: 2, end: 5 });
	expect(selectDownloadRange('bytes=5-', 10)).toEqual({ start: 5, end: 9 });
	expect(selectDownloadRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
	expect(selectDownloadRange('bytes=0-999', 10)).toEqual({ start: 0, end: 9 });
	for (const range of ['bytes=10-', 'bytes=-0', 'bytes=7-2', 'bytes=0-1,3-4', 'bytes=9007199254740993-', 'bytes=-'])
		expect(() => selectDownloadRange(range, 10)).toThrow();
	expect(() => selectDownloadRange('bytes=0-', 0)).toThrow();
});

it('keeps completed upload members in a batch denominator until the entire batch settles', async () => {
	const { groupTransferTasks } = await import('../../src/browser/transfers/transfer-presentation');
	const service = new WorkspaceTransfers(new AbortController().signal);
	const batchId = randomUUID();
	const first = service.start(
		{ ...input(), kind: 'upload', batchId, paths: ['/target/images/first.png'], totalBytes: 100 },
		async (progress) => {
			progress.update({ bytes: 100 });
		},
	);
	await first.done;
	let finish!: () => void;
	const second = service.start(
		{ ...input(), kind: 'upload', batchId, paths: ['/target/docs/second.txt'], totalBytes: 100 },
		async (progress) => {
			progress.update({ state: 'transferring', bytes: 50 });
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
		},
	);
	service.clear();
	expect(service.list()).toHaveLength(2);
	const group = groupTransferTasks(service.list()).groups[0];
	expect(group).toMatchObject({
		state: 'transferring',
		bytes: 150,
		totalBytes: 200,
	});
	expect(transferFileTree(group.paths, 32, group, service.list())).toMatchObject([
		{ name: 'images', children: [{ name: 'first.png', progress: 100 }] },
		{ name: 'docs', children: [{ name: 'second.txt', progress: 50 }] },
	]);
	finish();
	await second.done;
	expect(groupTransferTasks(service.list()).groups[0].state).toBe('completed');
	service.clear();
	expect(service.list()).toEqual([]);
	await service.dispose();
});

it('shows a partial failure while keeping each receiver path and the task state used for retry', async () => {
	const { groupTransferTasks } = await import('../../src/browser/transfers/transfer-presentation');
	const service = new WorkspaceTransfers(new AbortController().signal);
	const i18n = new FileManagerI18n(ref('zh-CN'));
	const batchId = randomUUID();
	try {
		const ok = service.start({ ...input(), batchId, destinationPath: '/archive' }, async () => {});
		const failed = service.start(
			{ ...input(), batchId, destination: 'C', destinationPath: '/backup' },
			async () => {
				throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
			},
		);
		await Promise.allSettled([ok.done, failed.done]);
		const { groups, membersById } = groupTransferTasks(service.list());
		const [task] = groups;
		const members = membersById.get(batchId)!;
		expect(task.state).toBe('failed');
		expect(transferDisplayState(task, members)).toBe('partial');
		expect(transferRoute(task, members, i18n).receivers).toMatchObject([
			{ name: 'B', path: '/archive/file', state: 'completed' },
			{ name: 'C', path: '/backup/file', state: 'failed', members: [{ id: failed.task.id }] },
		]);
	} finally {
		i18n.dispose();
		await service.dispose();
	}
});

it('replays each accepted batch once, and cancels only requested members across groups', async () => {
	const service = new WorkspaceTransfers(new AbortController().signal);
	const finish = Promise.withResolvers<void>();
	const action = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
		await Promise.race([
			finish.promise,
			new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
		]);
		signal.throwIfAborted();
	});
	try {
		const firstBatch = randomUUID();
		const members = ['one', 'two'].map((destination) => ({ input: { ...input(), destination }, action }));
		const group = service.startBatch(firstBatch, 'first', members);
		expect(service.startBatch(firstBatch, 'first', members)).toEqual(group);
		expect(() => service.startBatch(firstBatch, 'different', members)).toThrow('WORKSPACE_CONFLICT');
		const other = service.startBatch(randomUUID(), 'other', [
			{ input: { ...input(), destination: 'other' }, action },
		]);
		await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(3));
		service.cancelMany([group[0].id, other[0].id, other[0].id, randomUUID()]);
		await vi.waitFor(() =>
			expect(service.list().map(({ state }) => state)).toEqual(['canceled', 'preparing', 'canceled']),
		);
		finish.resolve();
		await vi.waitFor(() => expect(service.list()[1].state).toBe('completed'));
		expect(service.startBatch(firstBatch, 'first', members)).toEqual(group);
		expect(action).toHaveBeenCalledTimes(3);
	} finally {
		finish.resolve();
		await service.dispose();
	}
});

it('keeps the upload identity across a conflict and records idempotent skip without another upload', async () => {
	const service = new WorkspaceTransfers(new AbortController().signal);
	const original = { ...input(), kind: 'upload' as const, batchId: randomUUID(), totalBytes: 7 };

	const conflict = () =>
		service.start(
			original,
			async () => {
				throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
			},
			{ resumeUpload: true, awaitConflict: true },
		);

	try {
		const skipped = conflict();
		await expect(skipped.done).rejects.toThrow('WORKSPACE_FILE_EXISTS');
		service.skipUpload(skipped.task.id);
		service.skipUpload(skipped.task.id);
		const resumed = conflict();
		await expect(resumed.done).rejects.toThrow('WORKSPACE_FILE_EXISTS');
		const overwrite = vi.fn(async () => {});
		expect(() =>
			service.start({ ...original, id: resumed.task.id, paths: ['/other'] }, overwrite, {
				resumeUpload: true,
			}),
		).toThrow('WORKSPACE_CONFLICT');
		await service.start({ ...original, id: resumed.task.id }, overwrite, { resumeUpload: true }).done;
		expect(overwrite).toHaveBeenCalledOnce();
		expect(service.list().map(({ state }) => state)).toEqual(['skipped', 'completed']);
	} finally {
		await service.dispose();
	}
});
