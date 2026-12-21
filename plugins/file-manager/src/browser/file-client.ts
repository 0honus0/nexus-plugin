import { z } from 'zod';
import { FileSessionListSchema } from '../shared/file-session-types.js';
import { DirectoryPageSchema } from '../shared/workspace-file-http-types.js';
import { FileEntrySchema, type RemoteDirectory } from '../shared/workspace-file-types';
import {
	PluginHttpError,
	type PluginBrowserLogInput,
	type PluginContextApi,
	type PluginHttpQueueApi,
} from 'nexus-terminal/browser';
import { describeFileError } from './file-manager-error.js';

function isHttpRequestCanceled(cause: unknown): boolean {
	return cause instanceof DOMException && cause.name === 'AbortError';
}

/** Host authentication is inherited; callers select a view or plugin lifetime. */
export class FileClient {
	constructor(
		private readonly ctx: PluginContextApi,
		private readonly signal: AbortSignal,
		private readonly jsonTimeout?: number,
	) {
		this.request = this.request.bind(this);
	}

	url(path: string) {
		return this.ctx.app.http.url(path);
	}

	request(path: string, method?: string, data?: unknown): Promise<unknown>;

	request<Schema extends z.ZodType>(
		path: string,
		method: string | undefined,
		data: unknown,
		schema: Schema,
	): Promise<z.output<Schema>>;

	request(path: string, method = 'GET', data?: unknown, schema: z.ZodType = z.unknown()) {
		return this.ctx.app.http.json(path, schema, {
			method,
			signal:
				this.jsonTimeout === undefined
					? this.signal
					: AbortSignal.any([this.signal, AbortSignal.timeout(this.jsonTimeout)]),
			...(data === undefined
				? {}
				: {
						body: JSON.stringify(data),
						headers: { 'content-type': 'application/json' },
					}),
		});
	}

	async liveSessions(): Promise<ReadonlySet<string>> {
		const { items } = await this.request('sessions', 'GET', undefined, FileSessionListSchema);
		return new Set(items.map(({ id }) => id));
	}

	/** Read one logical directory. Never cache an incomplete or canceled listing. */
	async directory(sessionId: string, path: string, signal: AbortSignal): Promise<RemoteDirectory> {
		const active = AbortSignal.any([this.signal, signal]);
		const listing: RemoteDirectory = { path, entries: [] };
		const url = 'sessions/' + sessionId + '/directory?';
		let cursor: string | undefined;
		try {
			for (;;) {
				active.throwIfAborted();
				const query = new URLSearchParams({ path: listing.path, offset: String(listing.entries.length) });
				if (cursor) query.set('cursor', cursor);
				const page = await this.ctx.app.http.json(url + query, DirectoryPageSchema, { signal: active });
				if (cursor && (listing.path !== page.path || (page.truncated && cursor !== page.cursor)))
					throw new PluginHttpError(502, 'WORKSPACE_OPERATION_FAILED');
				cursor = page.cursor;
				active.throwIfAborted();
				listing.path = page.path;
				for (const entry of page.entries) listing.entries.push(entry);
				if (!page.truncated) return listing;
			}
		} finally {
			// A canceled read must not cancel its own release. If the browser
			// disappears the server expires the abandoned cursor independently.
			if (cursor)
				void this.ctx.app.http
					.json(url + new URLSearchParams({ cursor }), z.undefined(), { method: 'DELETE' })
					.catch(() => {});
		}
	}

	resolveFile(sessionId: string, path: string, signal: AbortSignal) {
		return this.ctx.app.http.json(
			'sessions/' + sessionId + '/files/resolve?' + new URLSearchParams({ path }),
			FileEntrySchema,
			{
				signal: AbortSignal.any([this.signal, signal]),
			},
		);
	}

	// A failed upload must be able to release its stage even when the
	// file's own request signal has been aborted. Keep cleanup bounded.
	discardUpload(path: string, reason: string) {
		return this.ctx.app.http.json(path + '?' + new URLSearchParams({ reason }), z.undefined(), {
			method: 'DELETE',
			signal: AbortSignal.any([this.signal, AbortSignal.timeout(5000)]),
		});
	}

	queue(concurrency: number): PluginHttpQueueApi {
		return this.ctx.app.http.queue({ concurrency });
	}

	async binary(path: string, options: RequestInit): Promise<Response> {
		const signal = options.signal ? AbortSignal.any([this.signal, options.signal]) : this.signal;
		return this.ctx.app.http.stream(path, { ...options, signal });
	}

	readonly report = (cause: unknown, retry?: PluginBrowserLogInput['retry']) => {
		if (this.signal.aborted || isHttpRequestCanceled(cause)) return;
		const error = describeFileError(cause, 'request', 'WORKSPACE_OPERATION_FAILED');
		const code = typeof error.code === 'string' ? error.code : 'WORKSPACE_OPERATION_FAILED';
		this.ctx.app.log.report({ level: 'error', code, userVisible: true, ...(retry && { retry }) });
	};
}
