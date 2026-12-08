import { ref, computed, inject, shallowRef, type InjectionKey } from 'vue';
import PQueue from 'p-queue';
import type { PluginContextApi } from 'nexus-terminal/browser';
import {
	TransferEventSchema,
	canCancelTransfer,
	isTransferFinished,
	type TransferTask,
} from '../../shared/workspace-transfer-types';
import { describeWorkspaceError } from '../workspace-error';
import { WorkspaceClient } from '../workspace-client';
import { workspaceUuid } from '../workspace-uuid';
import { groupTransferTasks } from './transfer-presentation';
import { ArchiveDownloadTicketSchema, FolderUploadConflictsSchema } from '../../shared/workspace-transfer-http-types';
import { treeForm, treeManifest, type UploadTreeEntry } from '../files/transfer-tree';

type UploadDecision = 'overwrite' | 'skip';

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
	readonly tasks = ref<TransferTask[]>([]);
	readonly open = ref(false);
	readonly focusedBatch = ref<string>();
	readonly connected = ref(false);
	readonly active = computed(() => this.tasks.value.filter((task) => !isTransferFinished(task.state)));
	readonly grouped = computed(() => groupTransferTasks(this.tasks.value));
	readonly history = computed(() =>
		this.grouped.value.groups
			.filter((task) => isTransferFinished(task.state))
			.sort((a, b) => b.updatedAt - a.updatedAt),
	);
	readonly #lifetime = new AbortController();
	readonly #signal: AbortSignal;
	readonly #client: WorkspaceClient;
	readonly #uploads = new PQueue({ concurrency: 3 });
	readonly #retryFiles = new Map<string, { file: File; sessionId: string; directory: string }>();
	readonly #uploadTreePaths = new Map<string, string[]>();
	readonly #completedIds = new Set<string>();
	readonly #backendIds = new Set<string>();
	readonly #controllers = new Map<string, AbortController>();
	readonly #prompts = shallowRef<UploadConflict[]>([]);
	readonly uploadConflicts = computed(() => this.#prompts.value);
	readonly #log: PluginContextApi['app']['log'];
	readonly #completed: () => void;

	constructor(ctx: PluginContextApi, viewSignal: AbortSignal, completed: () => void) {
		this.#signal = AbortSignal.any([ctx.signal, viewSignal, this.#lifetime.signal]);
		this.#signal.throwIfAborted();
		this.#client = new WorkspaceClient(ctx, this.#signal);
		this.#log = ctx.app.log;
		this.#completed = completed;
		this.#signal.addEventListener(
			'abort',
			() => {
				this.connected.value = false;
				this.#retryFiles.clear();
				this.#uploadTreePaths.clear();
				const pending = this.active.value.filter(
					(task) => this.#controllers.has(task.id) && canCancelTransfer(task),
				);
				if (pending.length && !ctx.signal.aborted)
					void this.#cancelBackend(
						pending.map(({ id }) => id),
						new WorkspaceClient(ctx, ctx.signal),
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

			onDisconnected: () => (this.connected.value = false),

			onMessage: (_socket, event) => this.#receive(event.data),
		});
	}

	readonly dispose = () => this.#lifetime.abort();

	#forget(id: string): void {
		this.#retryFiles.delete(id);
		this.#uploadTreePaths.delete(id);
		this.#completedIds.delete(id);
	}

	pathsFor(task: TransferTask): readonly string[] {
		return this.#uploadTreePaths.get(task.id) ?? task.paths;
	}

	accept(tasks: TransferTask[]) {
		if (this.#signal.aborted) return;
		const known = new Set(this.tasks.value.map(({ id }) => id));
		for (const task of tasks) {
			this.#backendIds.add(task.id);
			if (!known.has(task.id)) this.tasks.value.push(task);
		}
		if (tasks[0]?.batchId) {
			this.focusedBatch.value = tasks[0].batchId;
			this.open.value = true;
		}
	}

	#receive(data: string): void {
		if (this.#signal.aborted) return;
		try {
			const value = TransferEventSchema.parse(JSON.parse(data));
			if (value.type === 'snapshot') {
				const incoming = new Set(value.tasks.map((task) => task.id));
				for (const id of this.#backendIds) if (!incoming.has(id)) this.#forget(id);
				const local = this.tasks.value.filter(
					(task) =>
						!this.#backendIds.has(task.id) &&
						!incoming.has(task.id) &&
						(this.#retryFiles.has(task.id) || this.#controllers.has(task.id)),
				);
				this.#backendIds.clear();
				for (const task of value.tasks) this.#backendIds.add(task.id);
				this.tasks.value = [...value.tasks, ...local];
			} else {
				const current = new Map(this.tasks.value.map((task) => [task.id, task]));
				for (const id of value.removed) {
					current.delete(id);
					this.#backendIds.delete(id);
					this.#forget(id);
				}
				for (const task of value.tasks) {
					this.#backendIds.add(task.id);
					current.set(task.id, task);
				}
				this.tasks.value = [...current.values()];
			}
			let directoryChanged = false;
			for (const task of value.tasks) {
				if (!isTransferFinished(task.state) || this.#completedIds.has(task.id)) continue;
				this.#completedIds.add(task.id);
				if (task.state === 'completed' || task.state === 'skipped') this.#retryFiles.delete(task.id);
				// Reconcile remote entries after a confirmed mutation or an uncertain write.
				directoryChanged ||=
					task.kind !== 'download' && (task.state === 'completed' || task.state === 'unknown');
				if (task.error && ['failed', 'unknown'].includes(task.state))
					this.#log.report({
						level: 'error',
						code: typeof task.error.code === 'string' ? task.error.code : 'WORKSPACE_OPERATION_FAILED',
						params: { taskId: task.id },
						userVisible: false,
					});
			}
			if (directoryChanged) this.#completed();
		} catch (cause) {
			this.#client.report(cause);
		}
	}

	upload(sessionId: string, directory: string, files: FileList | File[], overwrite = false, destination = ''): void {
		if (this.#signal.aborted) return;
		const batch: UploadBatch = { id: workspaceUuid(), decision: overwrite ? 'overwrite' : undefined };
		for (const file of Array.from(files)) {
			if (this.#signal.aborted) return;
			const id = workspaceUuid();
			const controller = new AbortController();
			this.#retryFiles.set(id, { file, sessionId, directory });
			this.#controllers.set(id, controller);
			const path = directory.replace(/\/$/, '') + '/' + file.name;
			this.tasks.value.push({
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
			void this.#sendUpload(id, batch, sessionId, path, file, controller.signal);
		}
	}

	async #askUpload(id: string, label: string, path: string, batch: UploadBatch, signal: AbortSignal) {
		signal.throwIfAborted();
		if (batch.decision) return batch.decision;
		const task = this.tasks.value.find((item) => item.id === id);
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

	async #sendUpload(
		id: string,
		batch: UploadBatch,
		sessionId: string,
		path: string,
		file: File,
		signal: AbortSignal,
	): Promise<void> {
		const uploadSignal = AbortSignal.any([this.#signal, signal]);

		const attempt = async (chosen?: UploadDecision) => {
			let decision: UploadDecision | undefined;
			try {
				await this.#uploads.add(
					async () => {
						uploadSignal.throwIfAborted();
						decision = chosen ?? batch.decision;
						const query = new URLSearchParams({
							path,
							taskId: id,
							batchId: batch.id,
							size: String(file.size),
							overwrite: String(decision === 'overwrite'),
							conflict: decision === 'skip' ? 'skip' : 'prompt',
						});
						await this.#client.binary('sessions/' + sessionId + '/file?' + query, {
							method: 'PUT',
							body: file,
							headers: { 'Content-Type': 'application/octet-stream' },
							signal: uploadSignal,
						});
					},
					{ signal: uploadSignal },
				);
			} catch (cause) {
				if (
					!decision &&
					cause &&
					typeof cause === 'object' &&
					'code' in cause &&
					cause.code === 'WORKSPACE_FILE_EXISTS'
				)
					return 'conflict' as const;
				throw cause;
			}
		};

		try {
			if ((await attempt()) === 'conflict') {
				const decision = await this.#askUpload(id, file.name, path, batch, uploadSignal);
				uploadSignal.throwIfAborted();
				if (decision === 'skip') await this.#client.request('transfers/' + id + '/skip', 'POST');
				else await attempt(decision);
			}
		} catch (cause) {
			if (!this.#backendIds.has(id)) {
				const task = this.tasks.value.find((task) => task.id === id);
				if (task) {
					task.state = uploadSignal.aborted ? 'canceled' : 'failed';
					task.error = describeWorkspaceError(cause, 'upload', 'WORKSPACE_OPERATION_FAILED');
					task.updatedAt = Date.now();
				}
				if (!uploadSignal.aborted) this.#client.report(cause);
			}
		} finally {
			this.#controllers.delete(id);
		}
	}

	async download(sessionId: string, path: string, requestSignal?: AbortSignal): Promise<void> {
		const active = requestSignal ? AbortSignal.any([this.#signal, requestSignal]) : this.#signal;
		try {
			active.throwIfAborted();
			const file = 'sessions/' + sessionId + '/file?' + new URLSearchParams({ path });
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

	async uploadTree(sessionId: string, directory: string, entries: readonly UploadTreeEntry[], destination = '') {
		if (this.#signal.aborted || !entries.length) return;
		const taskId = workspaceUuid();
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, this.#signal]);
		const batch: UploadBatch = { id: taskId, tree: true };
		const remote = directory.replace(/\/$/u, '') + '/';
		this.#uploadTreePaths.set(
			taskId,
			entries.map(({ path, file }) => (file ? path : path + '/')),
		);
		this.#controllers.set(taskId, controller);
		this.tasks.value.push({
			id: taskId,
			kind: 'upload',
			state: 'queued',
			label: entries[0].path,
			source: '',
			destination,
			paths: entries.filter(({ path }) => !path.includes('/')).map(({ path }) => remote + path),
			destinationPath: directory,
			sessionIds: [sessionId],
			totalBytes: entries.reduce((size, { file }) => size + (file?.size ?? 0), 0),
			bytes: 0,
			completedItems: 0,
			totalItems: entries.length,
			currentFile: '',
			speed: 0,
			fallback: false,
			createdAt: Date.now(),
			updatedAt: Date.now(),
			retryable: false,
		});
		const path = 'sessions/' + sessionId + '/files/upload-tree';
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
				const answer = await this.#askUpload(taskId, name.split('/').at(-1)!, remote + name, batch, signal);
				(answer === 'overwrite' ? overwrite : skip).add(name);
			}
			signal.throwIfAborted();
			const task = this.tasks.value.find(({ id }) => id === taskId);
			if (task) task.state = 'queued';
			await this.#uploads.add(
				() =>
					this.#client.binary(path + '?' + new URLSearchParams({ directory, taskId }), {
						method: 'POST',
						body: treeForm(
							entries.filter(({ path }) => !skip.has(path)),
							overwrite,
						),
						signal,
					}),
				{ signal },
			);
		} catch (cause) {
			if (!this.#backendIds.has(taskId)) {
				const task = this.tasks.value.find(({ id }) => id === taskId);
				if (task) {
					task.state = signal.aborted ? 'canceled' : 'failed';
					task.updatedAt = Date.now();
					if (!signal.aborted)
						task.error = describeWorkspaceError(cause, 'upload', 'WORKSPACE_OPERATION_FAILED');
				}
			}
			if (!signal.aborted) this.#client.report(cause);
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
		['failed', 'canceled'].includes(task.state) &&
		(task.retryable || this.#retryFiles.has(task.id) || task.kind === 'download');

	async retry(task: TransferTask, overwrite = false, fingerprint?: string): Promise<void> {
		if (this.#signal.aborted) return;
		try {
			const local = this.#retryFiles.get(task.id);
			if (local) {
				this.#retryFiles.delete(task.id);
				this.upload(local.sessionId, local.directory, [local.file], overwrite);
				return;
			}
			if (task.kind === 'download' && task.archive) {
				await this.downloadArchive(task.sessionIds[0], task.paths);
				return;
			}
			if (task.kind === 'download') {
				await this.download(task.sessionIds[0], task.paths[0]);
				return;
			}
			await this.#client.request('transfers/' + task.id + '/retry', 'POST', { overwrite, fingerprint });
		} catch (cause) {
			this.#client.report(cause);
		}
	}

	async #cancelBackend(ids: string[], client = this.#client): Promise<void> {
		for (let offset = 0; offset < ids.length; offset += 128)
			await client.request('transfers/cancel', 'POST', { ids: ids.slice(offset, offset + 128) });
	}

	async cancel(tasks: TransferTask[]): Promise<void> {
		if (this.#signal.aborted) return;
		try {
			const requested = new Set(tasks.map(({ id }) => id));
			const pending = this.tasks.value.filter((task) => requested.has(task.id) && canCancelTransfer(task));
			for (const task of pending) this.#controllers.get(task.id)?.abort();
			await this.#cancelBackend(pending.map(({ id }) => id));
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
			this.tasks.value = this.tasks.value.filter((task) => {
				if (!local.has(task.id) || this.#backendIds.has(task.id) || live.has(task.batchId ?? task.id))
					return true;
				this.#forget(task.id);
				return false;
			});
		} catch (cause) {
			this.#client.report(cause);
		}
	}
}

export const workspaceTransfersKey: InjectionKey<WorkspaceTransfers> = Symbol('workspace-transfers');

export function useWorkspaceTransfers() {
	return inject(workspaceTransfersKey);
}
