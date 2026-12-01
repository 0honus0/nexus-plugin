import { addAbortListener } from 'node:events';

export class WriteQueue {
	#pending = Promise.resolve();

	run(signal, write) {
		if (signal.aborted) return Promise.reject(signal.reason);
		const { promise, resolve, reject } = Promise.withResolvers();
		const cancel = addAbortListener(signal, () => reject(signal.reason));
		this.#pending = this.#pending
			.then(() => {
				cancel[Symbol.dispose]();
				signal.throwIfAborted();
				return write();
			})
			.then(resolve, reject);
		return promise;
	}
}
