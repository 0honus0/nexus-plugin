import { z } from 'zod';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { terminalErrorCode } from './workspace-error.js';

function isHttpRequestCanceled(cause: unknown): boolean {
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

	async binary(path: string, options: RequestInit): Promise<Response> {
		const signal = options.signal ? AbortSignal.any([this.signal, options.signal]) : this.signal;
		return this.ctx.app.http.stream(path, { ...options, signal });
	}

	readonly report = (cause: unknown) => {
		if (this.signal.aborted || isHttpRequestCanceled(cause)) return;
		const code = terminalErrorCode(cause);
		this.ctx.app.log.report({ level: 'error', code, userVisible: true });
	};
}
