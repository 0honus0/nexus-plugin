import type { PluginHttpQueueApi } from 'nexus-terminal/browser';
import { PluginHttpError } from 'nexus-terminal/browser';
import PQueue from 'p-queue';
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

	async upload(client: FileClient, path: string, options: RequestInit) {
		this.#requests ??= client.queue(this.options.concurrency);
		const result = await this.#requests.stream(path, options);
		if (result.status !== 204) {
			await result.body?.cancel();
			throw new Error('WORKSPACE_TRANSFER_UNKNOWN');
		}
	}

	async send(client: FileClient, sessionId: string, file: File, prepare: () => URLSearchParams, signal: AbortSignal) {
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

				const send = (url: string, method: string, body?: Blob) =>
					this.upload(client, url, { method, body, headers, signal: active });

				if (single) return send(base + '?' + query, 'POST', file);
				let initialized = false;
				let offset = 0;

				const worker = async () => {
					while (offset < file.size) {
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
					stop.abort();
					// Only release an owned stage. A lost response may hide a
					// conflict or a successful publication, neither of which is cancelable here.
					const rejected = !initialized && cause instanceof PluginHttpError && cause.status < 500;
					if (!signal.aborted && !rejected && !isUploadConflict(cause))
						await client.request(path, 'DELETE').catch(() => {});
					throw cause;
				}
			},
			{ signal },
		);
	}
}
