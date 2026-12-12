import { z } from 'zod';
import { DirectoryPageSchema } from '../shared/workspace-file-http-types.js';
import { FileEntrySchema, type RemoteDirectory } from '../shared/workspace-file-types';
import { PluginHttpError, type PluginBrowserLogInput, type PluginContextApi } from 'nexus-terminal/browser';
import { describeWorkspaceError } from '../../../../shared/browser/workspace/workspace-error.js';

export function isHttpRequestCanceled(cause: unknown): boolean {
	return cause instanceof DOMException && cause.name === 'AbortError';
}

/** Host authentication is inherited; callers select a view or plugin lifetime. */
export class WorkspaceClient {
	constructor(
		private readonly ctx: PluginContextApi,
		private readonly signal: AbortSignal,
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
			signal: this.signal,
			...(data === undefined
				? {}
				: {
						body: JSON.stringify(data),
						headers: { 'content-type': 'application/json' },
					}),
		});
	}

	/** Read one logical directory. Never cache an incomplete or canceled listing. */
	async directory(sessionId: string, path: string, signal: AbortSignal): Promise<RemoteDirectory> {
		const active = AbortSignal.any([this.signal, signal]);
		const listing: RemoteDirectory = { path, entries: [] };
		for (;;) {
			active.throwIfAborted();
			const query = new URLSearchParams({ path: listing.path, offset: String(listing.entries.length) });
			const page = await this.ctx.app.http.json(
				'sessions/' + sessionId + '/directory?' + query,
				DirectoryPageSchema,
				{ signal: active },
			);
			active.throwIfAborted();
			if (listing.entries.length && listing.path !== page.path)
				throw new PluginHttpError(502, 'WORKSPACE_OPERATION_FAILED');
			listing.path = page.path;
			for (const entry of page.entries) listing.entries.push(entry);
			if (!page.truncated) return listing;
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

	async binary(path: string, options: RequestInit): Promise<Response> {
		const response = await this.ctx.app.http.request(path, { ...options, signal: options.signal ?? this.signal });
		if (!response.ok) {
			const code = z.object({ code: z.string() }).safeParse(await response.json().catch(() => undefined));
			throw new PluginHttpError(response.status, code.data?.code ?? 'WORKSPACE_OPERATION_FAILED');
		}
		return response;
	}

	readonly report = (cause: unknown, retry?: PluginBrowserLogInput['retry']) => {
		if (this.signal.aborted || isHttpRequestCanceled(cause)) return;
		const error = describeWorkspaceError(cause, 'request', 'WORKSPACE_OPERATION_FAILED');
		const code = typeof error.code === 'string' ? error.code : 'WORKSPACE_OPERATION_FAILED';
		this.ctx.app.log.report({ level: 'error', code, userVisible: true, ...(retry && { retry }) });
	};
}
