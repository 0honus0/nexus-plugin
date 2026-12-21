import type { PluginHttpQueueApi, PluginUploadOptions } from 'nexus-terminal/browser';
import { PluginHttpError } from 'nexus-terminal/browser';
import PQueue from 'p-queue';
import { FileManagerError } from '../file-manager-error.js';
import type { FileClient } from '../file-client';

const defaults = { concurrency: 3, partSize: 32 << 20, threshold: 256 << 20 };

export function isUploadConflict(cause: unknown): boolean {
	return typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'WORKSPACE_FILE_EXISTS';
}

/** Bound open files separately so a long selection cannot create thousands
 * of idle stages. Only the request queue owns network concurrency. */
export class UploadQueue {
	readonly #files: PQueue;
	#requests?: PluginHttpQueueApi;

	constructor(private readonly options = defaults) {
		this.#files = new PQueue({ concurrency: options.concurrency });
	}

	async upload(client: FileClient, path: string, options: PluginUploadOptions) {
		this.#requests ??= client.queue(this.options.concurrency);
		const status = await this.#requests.upload(path, options).catch((cause: unknown) => {
			if (cause instanceof PluginHttpError) {
				if (cause.status === 413) throw new PluginHttpError(cause.status, 'WORKSPACE_UPLOAD_TOO_LARGE');
				if (cause.code !== 'PLUGIN_HTTP_REQUEST_FAILED') throw cause;
				if (cause.status === 408 || cause.status === 504)
					throw new PluginHttpError(cause.status, 'WORKSPACE_UPLOAD_TIMEOUT');
				throw new PluginHttpError(cause.status, 'WORKSPACE_UPLOAD_HTTP_FAILED');
			}
			throw cause;
		});
		if (status !== 204) throw new FileManagerError('WORKSPACE_TRANSFER_UNKNOWN');
	}

	async send(
		client: FileClient,
		sessionId: string,
		file: File,
		prepare: () => URLSearchParams,
		signal: AbortSignal,
		progress?: (sent: number) => void,
	) {
		const { partSize, concurrency } = this.options;
		const base = 'sessions/' + sessionId + '/uploads';
		const headers = { 'Content-Type': 'application/octet-stream' };
		await this.#files.add(
			async () => {
				const single = file.size <= partSize || file.size < this.options.threshold;
				const query = prepare();
				if (!single) query.set('partSize', String(partSize));
				const task = query.get('taskId')!;
				const path = base + '/' + task;
				const stop = new AbortController();
				const active = AbortSignal.any([signal, stop.signal]);

				// Each XHR reports an absolute count for its own body. Only add
				// deltas, so parallel parts can finish in any order.
				let sent = 0;

				const send = (url: string, method: 'POST' | 'PUT', body?: Blob) => {
					let previous = 0;
					return this.upload(client, url, {
						method,
						body,
						headers,
						signal: active,

						onProgress(loaded) {
							if (active.aborted || loaded < previous) return;
							sent += loaded - previous;
							previous = loaded;
							progress?.(sent);
						},
					});
				};

				if (single) return send(base + '?' + query, 'POST', file);
				let initialized = false;
				let failed = false;
				let offset = 0;

				const worker = async () => {
					while (!failed && offset < file.size) {
						active.throwIfAborted();
						const start = offset;
						offset += partSize;
						await send(path + '/parts/' + start / partSize, 'PUT', file.slice(start, start + partSize));
					}
				};

				try {
					await send(base + '?' + query, 'POST');
					initialized = true;
					await Promise.all(
						Array.from({ length: Math.min(concurrency, Math.ceil(file.size / partSize)) }, worker),
					);
					await send(path + '/complete', 'POST');
				} catch (cause) {
					failed = true;
					// Only release an owned stage. A lost response may hide a
					// conflict or a successful publication, neither of which is cancelable here.
					const rejected = !initialized && cause instanceof PluginHttpError && cause.status < 500;
					if (!signal.aborted && !rejected && !isUploadConflict(cause)) {
						const reason =
							cause instanceof PluginHttpError && cause.code.startsWith('WORKSPACE_UPLOAD_')
								? cause.code
								: 'WORKSPACE_UPLOAD_INTERRUPTED';
						// Aborting an in-flight sibling first could make the backend
						// record a generic interruption before it receives the HTTP cause.
						if (reason === 'WORKSPACE_UPLOAD_INTERRUPTED') stop.abort();
						await client.discardUpload(path, reason).catch(() => {});
					}
					throw cause;
				} finally {
					if (failed) stop.abort();
				}
			},
			{ signal },
		);
	}
}
