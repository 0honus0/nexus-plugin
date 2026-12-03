export class SshSessionScope {
	#controller = new AbortController();
	#resources = new Set();
	#closing;
	signal = this.#controller.signal;

	onDispose(cleanup) {
		this.signal.throwIfAborted();
		this.#resources.add(cleanup);
		return () => this.#resources.delete(cleanup);
	}

	close() {
		return (this.#closing ??= Promise.resolve().then(async () => {
			this.#controller.abort();
			const result = await Promise.allSettled([...this.#resources].map(async (cleanup) => cleanup()));
			this.#resources.clear();
			const failures = result.filter((item) => item.status === 'rejected').map((item) => item.reason);
			if (failures.length) throw new AggregateError(failures, 'WORKSPACE_SESSION_CLOSE_FAILED');
		}));
	}
}
