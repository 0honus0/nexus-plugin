import { ref, computed, inject, shallowReactive, shallowRef, type InjectionKey } from 'vue';
import { isUploadConflict, UploadQueue } from './upload-queue';
import type { PluginContextApi } from 'nexus-terminal/browser';
import {
	TransferEventSchema,
	TransferTaskSchema,
	canCancelTransfer,
	isTransferFinished,
	isUncertainTransferError,
	type TransferTask,
} from '../../shared/workspace-transfer-types';
import { describeFileError } from '../file-manager-error.js';
import type { WorkspaceFilesState } from '../files/workspace-files-state';
import { FileClient } from '../file-client';
import { workspaceUuid } from '../workspace-uuid';
import { groupTransferTasks, indexTransferTasks } from './transfer-presentation';
import { ArchiveDownloadTicketSchema, FolderUploadConflictsSchema } from '../../shared/workspace-transfer-http-types';
import { FileSessionListSchema, sameFileSessionIdentity, type FileSessionInfo } from '../../shared/file-session-types';
import { treeForm, treeManifest, type UploadTreeEntry } from '../files/transfer-tree';

type UploadDecision = 'overwrite' | 'skip';

interface UploadOutcome {
	state: 'completed' | 'skipped' | 'failed' | 'canceled' | 'unknown';
	error?: TransferTask['error'];
}

interface UploadBatch {
	id: string;
	decision?: UploadDecision;
	tree?: boolean;
}

interface UploadConflict {
	id: string;
	label: string;
	path: string;
	batch: UploadBatch;
	resolve: (decision: UploadDecision) => void;
}

/** One store per Workspace window. Panel visibility and tab changes never own task lifetimes. */
export class WorkspaceTransfers {
	readonly #tasks = ref(new Map<string, TransferTask>());
	readonly tasks = computed(() => [...this.#tasks.value.values()]);
	readonly open = ref(false);
	readonly focusedBatch = ref<string>();
	readonly connected = ref(false);
	readonly active = computed(() => this.tasks.value.filter((task) => !isTransferFinished(task.state)));
	readonly batches = computed(() => indexTransferTasks(this.tasks.value));
	readonly activeGroups = computed(() => groupTransferTasks(this.batches.value.active));
	readonly history = computed(() => groupTransferTasks(this.batches.value.history, 'updatedAt'));
	readonly #lifetime = new AbortController();
	readonly #signal: AbortSignal;
	readonly #client: FileClient;
	// Outgoing HTTP bytes exist only in the sending window. Socket events
	// can replace whole tasks and always own the remote counters.
	readonly #sent = shallowReactive(new Map<string, number>());
	readonly #uploads = new UploadQueue();
	readonly #destinations = new Map<string, Promise<void>>();
	readonly #retryFiles = new Map<string, { file: File; directory: string }>();
	readonly #uploadOutcomes = new Map<string, UploadOutcome>();
	readonly #uploadTreePaths = shallowReactive(new Map<string, string[]>());
	readonly #completedIds = new Set<string>();
	readonly #backendIds = new Set<string>();
	readonly #controllers = new Map<string, AbortController>();
	readonly #prompts = shallowRef<UploadConflict[]>([]);
	readonly uploadConflicts = computed(() => this.#prompts.value);
	readonly #log: PluginContextApi['app']['log'];
	readonly #pendingCuts = new Map<string, string>();
	#snapshot: TransferTask[] = [];
	#hasSnapshot = false;
	#needsDirectorySync = false;

	constructor(
		ctx: PluginContextApi,
		viewSignal: AbortSignal,
		private readonly files: WorkspaceFilesState,
	) {
		this.#signal = AbortSignal.any([ctx.signal, viewSignal, this.#lifetime.signal]);
		this.#signal.throwIfAborted();
		this.#client = new FileClient(ctx, this.#signal);
		this.#log = ctx.app.log;
		this.#signal.addEventListener(
			'abort',
			() => {
				this.connected.value = false;
				this.#snapshot = [];
				this.#pendingCuts.clear();
				this.#retryFiles.clear();
				this.#sent.clear();
				this.#uploadOutcomes.clear();
				this.#uploadTreePaths.clear();
				const pending = this.active.value.filter(
					(task) => this.#controllers.has(task.id) && canCancelTransfer(task),
				);
				if (pending.length && !ctx.signal.aborted)
					void this.#cancelBackend(
						pending.map(({ id }) => id),
						new FileClient(ctx, ctx.signal),
					).catch(() => {});
				// Let each queued upload observe its signal and settle. PQueue.clear() drops its abort listener.
			},
			{ once: true },
		);
		ctx.app.ws.connect('/transfers', {
			signal: this.#signal,
			autoReconnect: { retries: Infinity, delay: 1500 },

			onConnected: () => {
				if (!this.#signal.aborted) this.connected.value = true;
			},

			onDisconnected: () => {
				this.#snapshot = [];
				this.connected.value = false;
				this.#needsDirectorySync = true;
				for (const [id, outcome] of this.#uploadOutcomes) this.#settleUpload(id, outcome);
			},

			onMessage: (_socket, event) => this.#receive(event.data),
		});
	}

	readonly dispose = () => this.#lifetime.abort();

	#forget(id: string): void {
		this.#controllers.get(id)?.abort();
		this.#pendingCuts.delete(id);
		this.#retryFiles.delete(id);
		this.#uploadOutcomes.delete(id);
		this.#sent.delete(id);
		this.#uploadTreePaths.delete(id);
		this.#completedIds.delete(id);
	}

	sentBytes(members: readonly TransferTask[]): number | undefined {
		let total = 0;
		let local = false;
		for (const member of members) {
			const sent = this.#sent.get(member.id);
			if (sent !== undefined) local = true;
			total += sent ?? member.bytes;
		}
		return local ? total : undefined;
	}

	#sending(id: string, sent: number) {
		const task = this.#tasks.value.get(id);
		if (!task || this.#controllers.get(id)?.signal.aborted) return;
		if (task.state === 'queued' || task.state === 'preparing') task.state = 'transferring';
		if (task.state === 'transferring') this.#sent.set(id, sent);
	}

	pathsFor(task: TransferTask): readonly string[] {
		return this.#uploadTreePaths.get(task.id) ?? task.paths;
	}

	accept(batchId: string | undefined) {
		if (this.#signal.aborted || !batchId) return;
		// Local uploads are visible while queued, before any HTTP reply.
		this.focusedBatch.value = batchId;
		this.open.value = true;
	}

	trackCut(task: TransferTask, generation: string) {
		if (this.#signal.aborted || this.files.clipboard.value?.generation !== generation) return;
		// A short move can finish over the socket before HTTP confirms acceptance.
		const current = this.#tasks.value.get(task.id) ?? task;
		if (current.state === 'completed') this.files.consumed(generation);
		else if (!isTransferFinished(current.state)) this.#pendingCuts.set(task.id, generation);
	}

	#receive(data: string): void {
		if (this.#signal.aborted) return;
		try {
			const value = TransferEventSchema.parse(JSON.parse(data));
			if (value.type === 'snapshot') {
				// Keep the previous history and local retry files until all pages arrive.
				for (const task of value.tasks) this.#snapshot.push(task);
				if (value.more) return;
				value.tasks = this.#snapshot;
				this.#snapshot = [];
				const incoming = new Map(value.tasks.map((task) => [task.id, task]));
				for (const id of this.#backendIds) if (!incoming.has(id)) this.#forget(id);
				for (const [id, task] of this.#tasks.value) {
					if (!this.#backendIds.has(id) && !incoming.has(id)) incoming.set(id, task);
				}
				this.#backendIds.clear();
				for (const task of value.tasks) this.#backendIds.add(task.id);
				this.#tasks.value = incoming;
				if (this.#hasSnapshot || this.#needsDirectorySync) this.files.changed();
				this.#hasSnapshot = true;
				this.#needsDirectorySync = false;
			} else {
				const current = this.#tasks.value;
				for (const id of value.removed) {
					current.delete(id);
					this.#backendIds.delete(id);
					this.#forget(id);
				}
				for (const task of value.tasks) {
					// The aborted body can reach the socket before the explicit cancel.
					// Never mask a real size mismatch, a commit, or an unknown outcome.
					if (
						task.state === 'failed' &&
						task.error?.code === 'WORKSPACE_UPLOAD_INTERRUPTED' &&
						(current.get(task.id)?.state === 'canceled' ||
							this.#uploadOutcomes.get(task.id)?.state === 'canceled' ||
							this.#controllers.get(task.id)?.signal.aborted)
					) {
						task.state = 'canceled';
						delete task.error;
					}
					this.#backendIds.add(task.id);
					current.set(task.id, task);
				}
				// Progress never changes membership or state. Update the reactive row
				// in place so unrelated batches and history retain their identity.
				for (const { fileProgress, ...update } of value.progress) {
					const task = current.get(update.id);
					if (!task || !this.#backendIds.has(update.id) || isTransferFinished(task.state)) continue;
					Object.assign(task, update);
					if (fileProgress) task.fileProgress = { ...task.fileProgress, ...fileProgress };
				}
				if (value.directorySessions.length) this.files.changed(value.directorySessions);
			}
			for (const task of value.tasks) {
				if (isTransferFinished(task.state)) this.#finishTask(task, value.type === 'changed');
			}
		} catch (cause) {
			this.#client.report(cause);
		}
	}

	#finishTask(task: TransferTask, changed: boolean) {
		// Another window may have canceled an upload while this one awaits a conflict decision.
		this.#controllers.get(task.id)?.abort();
		this.#sent.delete(task.id);
		this.#uploadOutcomes.delete(task.id);
		const generation = this.#pendingCuts.get(task.id);
		this.#pendingCuts.delete(task.id);
		if (generation && task.state === 'completed') this.files.consumed(generation);
		if (this.#completedIds.has(task.id)) return;
		this.#completedIds.add(task.id);
		if (['completed', 'skipped', 'unknown'].includes(task.state)) this.#retryFiles.delete(task.id);
		if (task.error && ['failed', 'unknown'].includes(task.state))
			this.#log.report({
				level: 'error',
				code: typeof task.error.code === 'string' ? task.error.code : 'WORKSPACE_OPERATION_FAILED',
				params: { taskId: task.id },
				userVisible:
					changed &&
					((task.kind === 'upload' && this.#controllers.has(task.id)) ||
						((task.kind === 'compress' || task.kind === 'extract') &&
							this.files.sessions.value.some(({ id }) => task.sessionIds.includes(id)))),
			});
	}

	#sessionIdentity(id: string) {
		const session = this.files.sessions.value.find((item) => item.id === id);
		return session && { connectionId: session.connectionId, serverIdentity: session.serverIdentity };
	}

	upload(sessionId: string, directory: string, files: FileList | File[], overwrite = false, destination = ''): void {
		if (this.#signal.aborted || !files.length) return;
		const batch: UploadBatch = { id: workspaceUuid(), decision: overwrite ? 'overwrite' : undefined };
		this.accept(batch.id);
		const sessionIdentity = this.#sessionIdentity(sessionId);
		for (const file of Array.from(files)) {
			if (this.#signal.aborted) return;
			const id = workspaceUuid();
			const controller = new AbortController();
			this.#retryFiles.set(id, { file, directory });
			this.#controllers.set(id, controller);
			const path = directory.replace(/\/$/, '') + '/' + file.name;
			this.#tasks.value.set(id, {
				id,
				batchId: batch.id,
				kind: 'upload',
				state: 'queued',
				label: file.name,
				source: '',
				destination,
				paths: [path],
				destinationPath: directory,
				sessionIds: [sessionId],
				sessionIdentity,
				totalBytes: file.size,
				bytes: 0,
				completedItems: 0,
				totalItems: 1,
				currentFile: '',
				speed: 0,
				fallback: false,
				createdAt: Date.now(),
				updatedAt: Date.now(),
				retryable: false,
			});
			// Keep conflict resolution and retries ordered for each destination.
			const key = sessionId + '\0' + path;

			const previous = this.#destinations.get(key);
			const signal = AbortSignal.any([this.#signal, controller.signal]);

			// Settle a canceled waiter immediately, but keep its place in the
			// chain so the next file still waits for any earlier conflict.
			const cancelWaiting = () => {
				this.#controllers.delete(id);
				this.#settleUpload(id, { state: 'canceled' });
			};

			const start = () => {
				signal.removeEventListener('abort', cancelWaiting);
				if (signal.aborted) return Promise.resolve();
				return this.#sendUpload(id, batch, sessionId, path, file, signal);
			};

			if (previous) signal.addEventListener('abort', cancelWaiting, { once: true });
			const current = previous ? previous.then(start, start) : start();
			this.#destinations.set(key, current);
			void current.finally(() => {
				if (this.#destinations.get(key) === current) this.#destinations.delete(key);
			});
		}
	}

	async #askUpload(id: string, label: string, path: string, batch: UploadBatch, signal: AbortSignal) {
		signal.throwIfAborted();
		const task = this.#tasks.value.get(id);
		this.#sent.delete(id);
		if (task) task.state = 'conflict';
		const { promise, resolve, reject } = Promise.withResolvers<UploadDecision>();
		const prompt = { id, label, path, batch, resolve };

		const abort = () => reject(signal.reason);

		signal.addEventListener('abort', abort, { once: true });
		this.#prompts.value = [...this.#prompts.value, prompt];
		try {
			return await promise;
		} finally {
			signal.removeEventListener('abort', abort);
			this.#prompts.value = this.#prompts.value.filter((item) => item !== prompt);
		}
	}

	resolveUploadConflict(id: string, decision: UploadDecision, remaining: boolean) {
		const prompt = this.#prompts.value.find((item) => item.id === id);
		if (!prompt) return;
		if (remaining) prompt.batch.decision = decision;
		const confirmed = this.#prompts.value.filter(
			(item) => item === prompt || (remaining && item.batch === prompt.batch),
		);
		this.#prompts.value = this.#prompts.value.filter((item) => !confirmed.includes(item));
		for (const item of confirmed) item.resolve(decision);
	}

	#settleUpload(id: string, outcome: UploadOutcome) {
		const task = this.#tasks.value.get(id);
		this.#uploadOutcomes.delete(id);
		if (!task || isTransferFinished(task.state)) return;
		const { state, error } = outcome;
		const acknowledged = state === 'completed' || state === 'skipped';
		if (this.connected.value && (acknowledged || this.#backendIds.has(id))) {
			// Keep the HTTP result until a socket update arrives or the socket disconnects.
			this.#uploadOutcomes.set(id, outcome);
			return;
		}
		if (acknowledged) this.#backendIds.add(id);
		if (acknowledged || (state === 'unknown' && !this.#backendIds.has(id))) this.#retryFiles.delete(id);
		this.#sent.delete(id);
		task.state = state;
		task.error = error;
		task.speed = 0;
		task.updatedAt = Date.now();
		if (state === 'completed') {
			task.bytes = task.totalBytes ?? task.bytes;
			task.completedItems = task.totalItems;
		}
		if (!this.connected.value && (state === 'completed' || state === 'unknown')) {
			this.#needsDirectorySync = true;
			this.files.changed(task.sessionIds);
		}
		if (error) this.#client.report(error);
	}

	#finishUploadFailure(id: string, cause: unknown, signal: AbortSignal, submitted: boolean) {
		const fallback =
			submitted && cause instanceof TypeError ? 'WORKSPACE_TRANSFER_UNKNOWN' : 'WORKSPACE_OPERATION_FAILED';
		const error = describeFileError(cause, 'upload', fallback);
		this.#settleUpload(id, {
			state: signal.aborted ? 'canceled' : isUncertainTransferError(error.code) ? 'unknown' : 'failed',
			error: signal.aborted ? undefined : error,
		});
	}

	// A socket can remain online without another event if a decision never arrived.
	// Only a still-pending conflict permits another explicit choice.
	async #recoverUpload(id: string, cause: unknown, signal: AbortSignal) {
		const remote = await this.#client
			.request('transfers/' + id, 'GET', undefined, TransferTaskSchema)
			.catch(() => undefined);
		signal.throwIfAborted();
		if (remote && isTransferFinished(remote.state)) {
			this.#backendIds.add(id);
			this.#tasks.value.set(id, remote);
			this.#finishTask(remote, true);
			if (remote.state === 'completed' || remote.state === 'unknown') this.files.changed(remote.sessionIds);
			return 'finished';
		}
		if ((remote ?? this.#tasks.value.get(id))?.state !== 'conflict') throw cause;
		this.#client.report(cause);
		return 'conflict';
	}

	async #sendUpload(
		id: string,
		batch: UploadBatch,
		sessionId: string,
		path: string,
		file: File,
		uploadSignal: AbortSignal,
	): Promise<void> {
		let submitted = false;
		let chosen: UploadDecision | undefined;
		let overwrite = false;

		const prepare = () => {
			uploadSignal.throwIfAborted();
			overwrite = (chosen ?? batch.decision) === 'overwrite';
			submitted = true;
			return new URLSearchParams({
				path,
				taskId: id,
				batchId: batch.id,
				size: String(file.size),
				overwrite: String(overwrite),
				conflict: 'prompt',
			});
		};

		try {
			for (;;) {
				uploadSignal.throwIfAborted();
				try {
					if (chosen === 'skip') {
						await this.#client.request('transfers/' + id + '/skip', 'POST');
						this.#settleUpload(id, { state: 'skipped' });
					} else {
						if (chosen === 'overwrite') {
							const task = this.#tasks.value.get(id);
							if (task?.state === 'conflict') task.state = 'queued';
						}
						await this.#uploads.send(this.#client, sessionId, file, prepare, uploadSignal, (sent) =>
							this.#sending(id, sent),
						);
						this.#settleUpload(id, { state: 'completed' });
					}
					return;
				} catch (cause) {
					if (!submitted || uploadSignal.aborted) throw cause;
					if (!chosen && !overwrite && isUploadConflict(cause)) {
						chosen = batch.decision;
					} else {
						if ((await this.#recoverUpload(id, cause, uploadSignal)) === 'finished') return;
						// Never replay a failed batch decision automatically.
						chosen = undefined;
					}
				}
				chosen ??= await this.#askUpload(id, file.name, path, batch, uploadSignal);
			}
		} catch (cause) {
			this.#finishUploadFailure(id, cause, uploadSignal, submitted);
		} finally {
			this.#controllers.delete(id);
		}
	}

	async download(sessionId: string, path: string, requestSignal?: AbortSignal): Promise<void> {
		const active = requestSignal ? AbortSignal.any([this.#signal, requestSignal]) : this.#signal;
		try {
			active.throwIfAborted();
			const file = 'sessions/' + sessionId + '/file?' + new URLSearchParams({ path, download: 'true' });
			const url = this.#client.url(file);
			await this.#client.binary(file, { method: 'HEAD', signal: active });
			if (active.aborted) return;
			const link = document.createElement('a');
			link.href = url;
			link.download = path.split('/').pop() ?? '';
			document.body.append(link);
			link.click();
			link.remove();
		} catch (cause) {
			if (!active.aborted) this.#client.report(cause);
		}
	}

	#treeSelection(id: string, remote: string, entries: readonly UploadTreeEntry[]) {
		this.#uploadTreePaths.set(
			id,
			entries.map(({ path, file }) => (file ? path : path + '/')),
		);
		return {
			label: entries[0].path,
			paths: entries.filter(({ path }) => !path.includes('/')).map(({ path }) => remote + path),
			totalBytes: entries.reduce((size, { file }) => size + (file?.size ?? 0), 0),
			totalItems: entries.length,
		};
	}

	async uploadTree(sessionId: string, directory: string, entries: readonly UploadTreeEntry[], destination = '') {
		if (this.#signal.aborted || !entries.length) return;
		const taskId = workspaceUuid();
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, this.#signal]);
		const batch: UploadBatch = { id: taskId, tree: true };
		this.accept(taskId);
		const remote = directory.replace(/\/$/u, '') + '/';
		this.#controllers.set(taskId, controller);
		this.#tasks.value.set(taskId, {
			id: taskId,
			kind: 'upload',
			state: 'preparing',
			...this.#treeSelection(taskId, remote, entries),
			source: '',
			destination,
			destinationPath: directory,
			sessionIds: [sessionId],
			sessionIdentity: this.#sessionIdentity(sessionId),
			bytes: 0,
			completedItems: 0,
			currentFile: '',
			speed: 0,
			fallback: false,
			createdAt: Date.now(),
			updatedAt: Date.now(),
			retryable: false,
		});
		const path = 'sessions/' + sessionId + '/files/upload-tree';
		let submitted = false;
		try {
			const preview = await this.#client.binary(path + '/preview', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ directory, manifest: treeManifest(entries) }),
				signal,
			});
			const { conflicts } = FolderUploadConflictsSchema.parse(await preview.json());
			signal.throwIfAborted();
			const overwrite = new Set<string>();
			const skip = new Set<string>();
			for (const name of conflicts) {
				const answer =
					batch.decision ??
					(await this.#askUpload(taskId, name.split('/').at(-1)!, remote + name, batch, signal));
				(answer === 'overwrite' ? overwrite : skip).add(name);
			}
			signal.throwIfAborted();
			const selected = entries.filter(({ path, file }) => !file || !skip.has(path));
			const task = this.#tasks.value.get(taskId);
			if (task) {
				task.state = 'queued';
				if (skip.size) Object.assign(task, this.#treeSelection(taskId, remote, selected));
			}
			const body = treeForm(selected, overwrite);
			submitted = true;
			await this.#uploads.upload(this.#client, path + '?' + new URLSearchParams({ directory, taskId }), {
				method: 'POST',
				body,
				signal,

				onProgress: (sent) => this.#sending(taskId, sent),
			});
			this.#settleUpload(taskId, { state: 'completed' });
		} catch (cause) {
			this.#finishUploadFailure(taskId, cause, signal, submitted);
		} finally {
			this.#controllers.delete(taskId);
		}
	}

	async downloadArchive(sessionId: string, paths: string[], requestSignal?: AbortSignal): Promise<void> {
		const signal = requestSignal ? AbortSignal.any([this.#signal, requestSignal]) : this.#signal;
		try {
			signal.throwIfAborted();
			const path = 'sessions/' + sessionId + '/files/download-archive';
			const response = await this.#client.binary(path, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ paths }),
				signal,
			});
			const { ticket, name } = ArchiveDownloadTicketSchema.parse(await response.json());
			signal.throwIfAborted();
			const link = document.createElement('a');
			link.href = this.#client.url(path + '/' + ticket);
			link.download = name;
			document.body.append(link);
			link.click();
			link.remove();
		} catch (cause) {
			if (!signal.aborted) this.#client.report(cause);
		}
	}

	abortUploads(id: string): void {
		for (const task of this.active.value) if (task.sessionIds.includes(id)) this.#controllers.get(task.id)?.abort();
	}

	readonly hasPending = (id?: string) => this.active.value.some((task) => !id || task.sessionIds.includes(id));

	readonly canRetry = (task: TransferTask) =>
		!this.#signal.aborted &&
		!task.replacedBy &&
		!(task.kind === 'download' && (!task.paths.length || task.pathCount !== undefined)) &&
		['failed', 'canceled'].includes(task.state) &&
		(task.retryable || this.#retryFiles.has(task.id) || task.kind === 'download');

	async #retrySessionId({ sessionIds, sessionIdentity }: TransferTask): Promise<string> {
		const original = sessionIds[0];
		if (!sessionIdentity) return original;

		const find = (sessions: readonly FileSessionInfo[]) =>
			sessions.find(({ id }) => id === original) ??
			sessions.find((session) => sameFileSessionIdentity(sessionIdentity, session));

		const current = find(this.files.sessions.value);
		if (current) return current.id;
		const { items } = await this.#client.request('sessions', 'GET', undefined, FileSessionListSchema);
		const replacement = find(items);
		if (replacement) return replacement.id;
		throw { code: 'WORKSPACE_SESSION_DISCONNECTED' };
	}

	async retry(task: TransferTask, overwrite = false, fingerprint?: string): Promise<void> {
		if (this.#signal.aborted) return;
		try {
			const local = this.#retryFiles.get(task.id);
			if (local) {
				const sessionId = await this.#retrySessionId(task);
				if (this.#signal.aborted || this.#retryFiles.get(task.id) !== local) return;
				this.#retryFiles.delete(task.id);
				this.upload(sessionId, local.directory, [local.file], overwrite);
				return;
			}
			if (task.kind === 'download' && (!task.paths.length || task.pathCount !== undefined)) return;
			if (task.kind === 'download' && task.archive) {
				await this.downloadArchive(await this.#retrySessionId(task), task.paths);
				return;
			}
			if (task.kind === 'download') {
				await this.download(await this.#retrySessionId(task), task.paths[0]);
				return;
			}
			await this.#client.request('transfers/' + task.id + '/retry', 'POST', { overwrite, fingerprint });
		} catch (cause) {
			this.#client.report(cause);
		}
	}

	async #cancelBackend(ids: string[], client = this.#client): Promise<void> {
		if (ids.length) await client.request('transfers/cancel', 'POST', { ids });
	}

	async cancel(tasks: TransferTask[]): Promise<void> {
		if (this.#signal.aborted) return;
		try {
			const requested = new Set(tasks.map(({ id }) => id));
			const pending: string[] = [];
			for (const id of requested) {
				const task = this.#tasks.value.get(id);
				if (!task || !canCancelTransfer(task)) continue;
				pending.push(id);
				this.#controllers.get(id)?.abort();
			}
			await this.#cancelBackend(pending);
		} catch (cause) {
			this.#client.report(cause);
		}
	}

	async clear(): Promise<void> {
		if (this.#signal.aborted) return;
		try {
			const groups = new Set(this.history.value.map((task) => task.batchId ?? task.id));
			const local = new Set(
				this.tasks.value
					.filter((task) => !this.#backendIds.has(task.id) && groups.has(task.batchId ?? task.id))
					.map((task) => task.id),
			);
			await this.#client.request('transfers/history', 'DELETE');
			if (this.#signal.aborted) return;
			// Server-owned history is removed by its delta/snapshot. Discard only captured local records.
			const live = new Set(this.active.value.map((task) => task.batchId ?? task.id));
			for (const id of local) {
				const task = this.#tasks.value.get(id);
				if (!task || this.#backendIds.has(id) || live.has(task.batchId ?? id)) continue;
				this.#forget(id);
				this.#tasks.value.delete(id);
			}
		} catch (cause) {
			this.#client.report(cause);
		}
	}
}

export const workspaceTransfersKey: InjectionKey<WorkspaceTransfers> = Symbol('workspace-transfers');

export function useWorkspaceTransfers() {
	return inject(workspaceTransfersKey);
}
