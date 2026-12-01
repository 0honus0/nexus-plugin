import type { RemoteShellApi, RemoteToolsSessionApi } from '@nexus-terminal/remote-tools/remote-tools-api';
import type { ClientChannel } from 'ssh2';
import { WorkspaceError } from './workspace-error';

interface PendingDirectory {
	path: string;
	expected: string;
	sent: boolean;
	resolve(value: { path: string }): void;
	reject(cause: unknown): void;
	timer: ReturnType<typeof setTimeout>;
	cleanup(): void;
}

/** The legacy prompt-safe directory queue. A newer request replaces an unsent request.
 * Cancellation only stops waiting; an already submitted cd is never "rolled back".
 */
export class WorkspaceDirectory {
	#pending?: PendingDirectory;
	#closed = false;
	#generation = 0;
	readonly #shell: RemoteShellApi;
	readonly #initialized: Promise<void>;

	constructor(remote: RemoteToolsSessionApi, channel: ClientChannel) {
		this.#shell = remote.openShell({
			write: (bytes) => {
				if (!this.#closed) channel.write(bytes);
			},

			onPrompt: () => this.#prompt(),
		});
		this.#initialized = this.#shell.ensureHook();
		// Unsupported shells keep their ordinary PTY; directory actions report the original failure on demand.
		void this.#initialized.catch(() => {});
	}

	#finish(cause?: unknown, path?: string) {
		const task = this.#pending;
		if (!task) return;
		this.#pending = undefined;
		clearTimeout(task.timer);
		task.cleanup();
		if (cause) task.reject(cause);
		else task.resolve({ path: path! });
	}

	#prompt() {
		const task = this.#pending;
		if (!task || this.#closed) return;
		if (!task.sent) {
			task.sent = true;
			try {
				this.#shell.changeDirectory(task.path);
			} catch (cause) {
				this.#finish(cause);
			}
			return;
		}
		void this.#shell.currentDirectory().then(
			(path) => {
				if (this.#pending === task)
					this.#finish(
						path === task.expected ? undefined : new WorkspaceError('WORKSPACE_DIRECTORY_UNCHANGED', 409),
						path,
					);
			},
			(cause) => {
				if (this.#pending === task) this.#finish(cause);
			},
		);
	}

	filterOutput(bytes: Buffer) {
		return Buffer.from(this.#shell.filterOutput(bytes));
	}

	noteUserInput() {
		this.#shell.noteUserInput();
	}

	release() {
		this.#generation++;
		this.#finish(new WorkspaceError('WORKSPACE_SESSION_NOT_FOUND', 409));
		this.#shell.onAttachmentReleased();
	}

	async read(signal?: AbortSignal) {
		await this.#initialized;
		signal?.throwIfAborted();
		return { path: await this.#shell.currentDirectory(signal) };
	}

	async change(path: string, signal: AbortSignal) {
		const request = ++this.#generation;
		this.#finish(new WorkspaceError('WORKSPACE_DIRECTORY_REPLACED', 409));
		if (!path.startsWith('/') || /[\x00-\x1f\x7f-\x9f]/u.test(path))
			throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
		await this.#initialized;
		signal.throwIfAborted();
		const expected = await this.#shell.resolveDirectory(path, signal);
		if (request !== this.#generation) throw new WorkspaceError('WORKSPACE_DIRECTORY_REPLACED', 409);
		signal.throwIfAborted();
		if (this.#closed) throw new WorkspaceError('WORKSPACE_SESSION_NOT_FOUND', 409);
		this.#finish(new WorkspaceError('WORKSPACE_DIRECTORY_REPLACED', 409));
		return new Promise<{ path: string }>((resolve, reject) => {
			const abort = () => this.#finish(new WorkspaceError('WORKSPACE_DIRECTORY_CANCELED', 409));

			this.#pending = {
				path,
				expected,
				sent: false,
				resolve,
				reject,
				timer: setTimeout(
					() => this.#finish(new WorkspaceError('WORKSPACE_DIRECTORY_PROMPT_TIMEOUT', 409)),
					30000,
				),

				cleanup: () => signal.removeEventListener('abort', abort),
			};
			this.#pending.timer.unref();
			signal.addEventListener('abort', abort, { once: true });
			if (this.#shell.isAtPrompt) this.#prompt();
		});
	}

	close() {
		this.#generation++;
		this.#closed = true;
		this.#finish(new WorkspaceError('WORKSPACE_SESSION_NOT_FOUND', 409));
		this.#shell.close();
	}
}
