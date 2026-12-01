import type { WebSocket } from 'ws';
import type { RemoteToolsSessionApi } from '@nexus-terminal/remote-tools/remote-tools-api';
import type { PluginLogApi } from 'nexus-terminal/node';
import { WorkspaceError, describeWorkspaceStatusError } from './workspace-error';
import type { StatusEvent } from '../shared/workspace-status-types';

interface StatusSubscription {
	socket: WebSocket;
	controller: AbortController;
	failed: boolean;
}

/** Owns only WS scheduling. Remote tools owns collection; the caller owns SSH. */
export class WorkspaceStatus {
	#subscription?: StatusSubscription;
	#timer?: ReturnType<typeof setTimeout>;
	#disposed = false;
	#collecting: Promise<void> = Promise.resolve();

	constructor(
		private readonly tools: RemoteToolsSessionApi,
		private readonly log: PluginLogApi,
	) {}

	stop() {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const previous = this.#subscription;
		previous?.controller.abort();
		this.#subscription = undefined;
		previous?.socket.close(1000);
		this.tools.resetStatus();
	}

	attach(socket: WebSocket) {
		if (this.#disposed) throw new WorkspaceError('WORKSPACE_SESSION_NOT_FOUND', 404);
		if (this.#subscription) throw new WorkspaceError('WORKSPACE_ALREADY_ATTACHED', 409);
		const subscription = { socket, controller: new AbortController(), failed: false };
		this.#subscription = subscription;

		// A new subscriber waits for the prior aborted read to finish; sampling never overlaps.
		this.#collecting = this.#collecting.then(() => this.#sample(subscription));

		const detach = () => {
			if (this.#subscription === subscription) this.stop();
		};

		socket.once('close', detach);
		socket.on('error', detach);
		socket.on('message', () => socket.close(1008));
		if (socket.readyState !== 1) this.stop();
	}

	#send(subscription: StatusSubscription, event: StatusEvent) {
		const { socket, controller } = subscription;
		if (controller.signal.aborted || this.#subscription !== subscription || socket.readyState !== 1) return;
		if (socket.bufferedAmount > 65536) socket.close(1013);
		else socket.send(JSON.stringify(event));
	}

	async #sample(subscription: StatusSubscription) {
		const { signal } = subscription.controller;
		if (signal.aborted) return;
		try {
			const status = await this.tools.getStatus({ signal });
			if (signal.aborted) return;
			this.#send(subscription, { type: 'sample', sample: status });
			subscription.failed = false;
		} catch (cause) {
			if (signal.aborted) return;
			this.tools.resetStatus();
			const error = describeWorkspaceStatusError(cause);
			this.#send(subscription, { type: 'error', error });
			if (!subscription.failed)
				this.log.report({
					level: 'warn',
					code: /^[A-Z][A-Z0-9_]*$/u.test(String(error.code))
						? String(error.code)
						: 'WORKSPACE_STATUS_UNAVAILABLE',
				});
			subscription.failed = true;
		} finally {
			if (!signal.aborted)
				this.#timer = setTimeout(() => {
					this.#collecting = this.#sample(subscription);
				}, 3000);
		}
	}

	async dispose() {
		this.#disposed = true;
		this.stop();
		await this.#collecting;
	}
}
