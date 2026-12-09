import type { PluginContextApi } from 'nexus-terminal/browser';
import { FileSessionListSchema } from '../shared/file-session-types.js';
import type { FileManagerWindow } from './file-manager-window.js';
import { WorkspaceClient } from './workspace-client.js';

/** 每次页面恢复共享一次会话检查，各窗口只协调自己持有的会话。 */
export class FileManagerResume {
	readonly #windows = new Set<FileManagerWindow>();
	#current?: AbortController;

	constructor(private readonly context: PluginContextApi) {
		context.app.lifecycle.onResume(this.#resume, context.signal);
	}

	track(window: FileManagerWindow, signal: AbortSignal): void {
		signal.throwIfAborted();
		this.#windows.add(window);
		signal.addEventListener('abort', () => this.#windows.delete(window), { once: true });
	}

	readonly #resume = async (): Promise<void> => {
		this.#current?.abort();
		const request = new AbortController();
		this.#current = request;
		const signal = AbortSignal.any([this.context.signal, request.signal]);
		let pending: Promise<ReadonlySet<string>> | undefined;

		const readSessions = () =>
			(pending ??= new WorkspaceClient(this.context, signal)
				.request('sessions', 'GET', undefined, FileSessionListSchema)
				.then(({ items }) => new Set(items.map(({ id }) => id))));

		try {
			const results = await Promise.allSettled(
				[...this.#windows].map((window) => window.resume(readSessions, signal)),
			);
			if (signal.aborted) return;
			const failure = results.find((result) => result.status === 'rejected');
			if (failure) throw failure.reason;
		} finally {
			if (this.#current === request) this.#current = undefined;
		}
	};
}
