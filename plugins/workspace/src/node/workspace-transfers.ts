import { randomUUID } from 'node:crypto';
import PQueue from 'p-queue';
import type { TransferTask } from '../shared/workspace-transfer-types';
import { canCancelTransfer, isTransferFinished } from '../shared/workspace-transfer-types';
import type { SessionReconnect } from '../shared/workspace-types';
import { WorkspaceError, describeWorkspaceRequestError } from './workspace-error';

type TaskInput = Pick<
	TransferTask,
	'kind' | 'label' | 'source' | 'destination' | 'sessionIds' | 'paths' | 'destinationPath'
> &
	Partial<Pick<TransferTask, 'id' | 'batchId' | 'totalBytes' | 'method' | 'archive'>>;

export interface TransferProgress {
	readonly signal: AbortSignal;
	update(
		patch: Partial<
			Pick<
				TransferTask,
				| 'state'
				| 'label'
				| 'paths'
				| 'bytes'
				| 'totalBytes'
				| 'currentFile'
				| 'method'
				| 'fallback'
				| 'completedItems'
				| 'totalItems'
			>
		>,
	): void;
}

type TransferTrust = Omit<SessionReconnect, 'manual'>;

type Action = (progress: TransferProgress, overwrite: boolean, trust: TransferTrust) => Promise<void | 'skipped'>;

interface TransferRecord {
	task: TransferTask;
	controller: AbortController;
	action?: Action;
	done: Promise<void>;
	trust: TransferTrust;
	retry?: { overwrite: boolean; fingerprint?: string; task: TransferTask };
}

type TransferState = Pick<TransferTask, 'id' | 'kind' | 'state' | 'method'>;

interface TransferChange {
	type: 'changed';
	tasks: TransferTask[];
	removed: string[];
}

/** Bounded queue/history, throttled deltas and backend-owned cancellation. No file bytes enter WS. */
export class WorkspaceTransfers {
	readonly #queue = new PQueue({ concurrency: 4 });
	readonly #records = new Map<string, TransferRecord>();
	readonly #batches = new Map<string, { identity: string; tasks: TransferTask[] }>();
	readonly #listeners = new Set<(event: TransferChange) => void>();
	readonly #dirty = new Set<string>();
	readonly #removed = new Set<string>();
	#timer?: ReturnType<typeof setTimeout>;

	constructor(
		private readonly lifetime: AbortSignal,
		private readonly onState: (task: TransferState) => void = () => {},
	) {}

	#notifyState({ id, kind, state, method }: TransferTask) {
		this.onState({ id, kind, state, method });
	}

	#flush() {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const event: TransferChange = {
			type: 'changed',
			tasks: [...this.#dirty].flatMap((id) => {
				const record = this.#records.get(id);
				return record ? [structuredClone(record.task)] : [];
			}),
			removed: [...this.#removed],
		};
		this.#dirty.clear();
		this.#removed.clear();
		if (event.tasks.length || event.removed.length) for (const listener of this.#listeners) listener(event);
	}

	#changed(id: string) {
		this.#dirty.add(id);
		this.#timer ??= setTimeout(() => this.#flush(), 150);
		this.#timer.unref();
	}

	#get(id: string) {
		const record = this.#records.get(id);
		if (!record) throw new WorkspaceError('WORKSPACE_TRANSFER_NOT_FOUND', 404);
		return record;
	}

	#finishedGroups() {
		const groups = new Map<string, { members: TransferRecord[]; finished: boolean; updatedAt: number }>();
		for (const record of this.#records.values()) {
			const { id, batchId, state, updatedAt } = record.task;
			const key = batchId ?? id;
			const group = groups.get(key);
			if (group) {
				group.members.push(record);
				group.finished &&= isTransferFinished(state);
				group.updatedAt = Math.max(group.updatedAt, updatedAt);
			} else groups.set(key, { members: [record], finished: isTransferFinished(state), updatedAt });
		}
		return [...groups.values()]
			.filter((group) => group.finished)
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.map((group) => group.members);
	}

	#prune() {
		for (const items of this.#finishedGroups().slice(100))
			for (const { task } of items) {
				this.#records.delete(task.id);
				this.#dirty.delete(task.id);
				this.#removed.add(task.id);
			}
	}

	#available(count: number) {
		this.lifetime.throwIfAborted();
		if ([...this.#records.values()].filter(({ task }) => !isTransferFinished(task.state)).length + count > 128)
			throw new WorkspaceError('WORKSPACE_TRANSFER_LIMIT', 409);
	}

	replayBatch(batchId: string, identity: string) {
		this.lifetime.throwIfAborted();
		const accepted = this.#batches.get(batchId);
		if (accepted) {
			if (accepted.identity !== identity) throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
			return structuredClone(accepted.tasks);
		}
	}

	startBatch(batchId: string, identity: string, items: { input: TaskInput; action: Action }[]) {
		const accepted = this.replayBatch(batchId, identity);
		if (accepted) return accepted;
		this.#available(items.length);
		const tasks = items.map(
			({ input, action }) => this.start({ ...input, batchId }, action, { retryable: true }).task,
		);
		this.#batches.set(batchId, { identity, tasks });
		if (this.#batches.size > 256) {
			const active = new Set(
				[...this.#records.values()]
					.filter(({ task }) => !isTransferFinished(task.state))
					.map(({ task }) => task.batchId),
			);
			const oldest = [...this.#batches.keys()].find((id) => !active.has(id));
			if (oldest) this.#batches.delete(oldest);
		}
		return structuredClone(tasks);
	}

	start(
		input: TaskInput,
		action: Action,
		options: {
			retryable?: boolean;
			signal?: AbortSignal;
			overwrite?: boolean;
			trust?: TransferTrust;
			resumeUpload?: boolean;
			awaitConflict?: boolean;
		} = {},
	) {
		const id = input.id ?? randomUUID();
		const previous = this.#records.get(id)?.task;
		if (
			previous &&
			(!options.resumeUpload ||
				input.kind !== 'upload' ||
				previous.kind !== 'upload' ||
				previous.state !== 'conflict' ||
				previous.error?.code !== 'WORKSPACE_FILE_EXISTS' ||
				previous.batchId !== input.batchId ||
				previous.totalBytes !== input.totalBytes ||
				previous.sessionIds[0] !== input.sessionIds[0] ||
				previous.paths[0] !== input.paths[0])
		)
			throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
		this.#available(previous ? 0 : 1);
		const controller = new AbortController();
		const signal = AbortSignal.any([this.lifetime, controller.signal, ...(options.signal ? [options.signal] : [])]);
		const task: TransferTask = {
			...input,
			id,
			state: 'queued',
			bytes: 0,
			totalBytes: input.totalBytes ?? null,
			completedItems: 0,
			totalItems: input.paths.length,
			currentFile: '',
			speed: 0,
			fallback: false,
			createdAt: previous?.createdAt ?? Date.now(),
			updatedAt: Date.now(),
			retryable: options.retryable ?? false,
		};
		let execution: Promise<void> | undefined;
		let started = false,
			sampledAt = performance.now(),
			sampledBytes = 0;
		const record: TransferRecord = {
			task,
			controller,
			action,
			done: Promise.resolve(),
			trust: options.trust ?? {},
		};
		this.#records.set(id, record);
		this.#notifyState(task);
		this.#changed(id);

		const fail = (cause: unknown) => {
			const error = describeWorkspaceRequestError(cause, 'transfer');
			task.state =
				String(error.code).includes('UNKNOWN') ||
				error.code === 'WORKSPACE_TRANSFER_ROLLBACK_FAILED' ||
				error.code === 'REMOTE_TOOLS_TRANSFER_CLEANUP' ||
				(signal.aborted && task.state === 'committing')
					? 'unknown'
					: signal.aborted
						? 'canceled'
						: options.awaitConflict && error.code === 'WORKSPACE_FILE_EXISTS'
							? 'conflict'
							: 'failed';
			task.error = error;
			if (cause instanceof WorkspaceError && cause.fingerprint)
				task.host = {
					fingerprint: cause.fingerprint,
					previousFingerprint: cause.previousFingerprint,
					jump: cause.jump,
				};
			this.#notifyState(task);
			if (!task.retryable || task.state === 'unknown') {
				record.action = undefined;
				task.retryable = false;
			}
			task.speed = 0;
			task.updatedAt = Date.now();
			this.#changed(id);
			this.#prune();
		};

		record.done = this.#queue
			.add(
				() =>
					(execution = (async () => {
						started = true;
						const progress: TransferProgress = {
							signal,

							update: (patch) => {
								if (task.state === 'canceling' || isTransferFinished(task.state)) return;
								const previousState = task.state;
								Object.assign(task, patch);
								if (previousState !== task.state) this.#notifyState(task);
								task.updatedAt = Date.now();
								const now = performance.now(),
									elapsed = (now - sampledAt) / 1000;
								if (elapsed >= 0.4) {
									task.speed = Math.max(0, (task.bytes - sampledBytes) / elapsed);
									sampledAt = now;
									sampledBytes = task.bytes;
								}
								this.#changed(id);
							},
						};
						try {
							signal.throwIfAborted();
							progress.update({ state: 'preparing' });
							const result = await action(progress, options.overwrite ?? false, record.trust);
							// A resolved commit has already crossed its final cancellation checkpoint.
							if (task.kind !== 'extract' && task.state !== 'committing') signal.throwIfAborted();
							record.action = undefined;
							task.retryable = false;
							task.state = result ?? 'completed';
							this.#notifyState(task);
							task.speed = 0;
							task.updatedAt = Date.now();
							this.#changed(id);
							this.#prune();
						} catch (cause) {
							fail(cause);
							throw cause;
						}
					})()),
				{ signal },
			)
			.then(
				() => {},
				async (cause) => {
					if (started && execution) return execution;
					fail(cause);
					throw cause;
				},
			);
		void record.done.catch(() => {});
		return { task: structuredClone(task), done: record.done };
	}

	list() {
		return [...this.#records.values()].map((r) => structuredClone(r.task));
	}

	cancel(id: string) {
		this.#stop(this.#get(id));
	}

	cancelMany(ids: string[]) {
		for (const id of ids) {
			const record = this.#records.get(id);
			if (record) this.#stop(record);
		}
	}

	skipUpload(id: string) {
		const record = this.#get(id);
		const { task } = record;
		if (task.kind !== 'upload' || (task.state !== 'conflict' && task.state !== 'skipped'))
			throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
		if (task.state === 'skipped') return;
		task.state = 'skipped';
		task.error = undefined;
		task.updatedAt = Date.now();
		this.#notifyState(task);
		this.#changed(id);
		this.#prune();
	}

	#stop(record: TransferRecord) {
		const { task } = record;
		if (!canCancelTransfer(task)) return;
		const waiting = task.state === 'conflict';
		task.state = waiting ? 'canceled' : 'canceling';
		if (waiting) task.error = undefined;
		task.speed = 0;
		task.updatedAt = Date.now();
		this.#notifyState(task);
		this.#changed(task.id);
		record.controller.abort();
		if (waiting) this.#prune();
	}

	async cancelSession(id: string) {
		const items = [...this.#records.values()].filter(
			(r) => r.task.sessionIds.includes(id) && !isTransferFinished(r.task.state),
		);
		for (const r of items) this.#stop(r);
		await Promise.allSettled(items.map((r) => r.done));
	}

	retry(id: string, overwrite: boolean, fingerprint?: string) {
		const r = this.#get(id);
		if (r.retry) {
			if (r.retry.overwrite !== overwrite || r.retry.fingerprint !== fingerprint)
				throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
			return structuredClone(r.retry.task);
		}
		if (!r.action || !r.task.retryable || !['failed', 'canceled'].includes(r.task.state))
			throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
		if (r.task.host?.fingerprint !== fingerprint) throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
		const trust =
			fingerprint && r.task.host?.jump
				? {
						...r.trust,
						jumpHostFingerprints: {
							...r.trust.jumpHostFingerprints,
							[r.task.host.jump.connectionId]: fingerprint,
						},
					}
				: fingerprint
					? { ...r.trust, hostKeyFingerprint: fingerprint }
					: r.trust;
		const { kind, label, source, destination, sessionIds, paths, destinationPath, totalBytes, method, batchId } =
			r.task;
		const input = {
			kind,
			label,
			source,
			destination,
			sessionIds,
			paths,
			destinationPath,
			totalBytes,
			method,
			batchId,
		};
		const task = this.start(input, r.action, { retryable: true, overwrite, trust }).task;
		r.retry = { task, overwrite, fingerprint };
		r.task.replacedBy = task.id;
		r.task.retryable = false;
		r.action = undefined;
		this.#changed(id);
		return structuredClone(task);
	}

	clear() {
		for (const group of this.#finishedGroups())
			for (const { task } of group) {
				this.#records.delete(task.id);
				this.#dirty.delete(task.id);
				this.#removed.add(task.id);
			}
		this.#flush();
	}

	subscribe(listener: (event: TransferChange) => void) {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	async dispose() {
		for (const r of this.#records.values()) r.controller.abort();
		await Promise.allSettled([...this.#records.values()].map((r) => r.done));
		clearTimeout(this.#timer);
		this.#listeners.clear();
		this.#records.clear();
		this.#batches.clear();
	}
}
