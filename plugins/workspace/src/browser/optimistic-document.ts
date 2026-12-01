import type { PluginTasksApi } from 'nexus-terminal/browser';
import { ref, shallowRef, type ShallowRef } from 'vue';

interface DocumentOptions<T> {
	read(): Promise<T>;
	write(value: T): Promise<T>;
	isSame?(previous: T, next: T): boolean;
	report(cause: unknown): void;
	readonly signal: AbortSignal;
	readonly tasks?: PluginTasksApi;
}

type Edit<T> = { kind: 'read' | 'mutation'; run(value: T): Promise<T> } | { kind: 'change'; apply(value: T): T };

type Operation<T> = Edit<T> & { promise: Promise<boolean>; resolve(ok: boolean): void };

/** Serializes writes against confirmed versions and replays only pending edits over new snapshots. */
export class OptimisticDocument<T> {
	readonly state: ShallowRef<T>;
	readonly loaded = ref(false);
	readonly busy = ref(false);
	readonly #options: DocumentOptions<T>;
	readonly #pending: Operation<T>[] = [];
	#confirmed: T;
	#worker?: symbol;

	constructor(initial: T, options: DocumentOptions<T>) {
		this.#confirmed = initial;
		this.#options = options;
		this.state = shallowRef(initial);
	}

	readonly refresh = () =>
		this.#enqueue({
			kind: 'read',

			run: () => this.#options.read(),
		});

	mutate(run: (value: T) => Promise<T>): Promise<boolean> {
		return this.#enqueue({ kind: 'mutation', run });
	}

	change(apply: (value: T) => T): Promise<boolean> {
		return this.#enqueue({ kind: 'change', apply });
	}

	async flush(): Promise<void> {
		for (;;) {
			const writes = this.#pending.filter(({ kind }) => kind !== 'read');
			if (!writes.length) return;
			await Promise.all(writes.map(({ promise }) => promise));
		}
	}

	#enqueue(edit: Edit<T>): Promise<boolean> {
		if (this.#options.signal.aborted || (edit.kind !== 'read' && !this.loaded.value)) return Promise.resolve(false);
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const operation = { ...edit, promise, resolve };
		this.#pending.push(operation);
		try {
			this.#publish();
		} catch (cause) {
			const index = this.#pending.indexOf(operation);
			if (index !== -1) this.#pending.splice(index, 1);
			resolve(false);
			this.#options.report(cause);
			return promise;
		}
		this.#schedule();
		this.busy.value = true;
		return promise;
	}

	#schedule(): void {
		if (this.#worker) return;
		const { tasks } = this.#options;
		const worker = Symbol();
		this.#worker = worker;

		const run = () => this.#drain(worker);

		void Promise.resolve()
			.then(() => (tasks ? tasks.run(run) : run()))
			.catch((cause: unknown) => {
				// The owner may reject before running or after a newer worker was admitted.
				if (this.#worker !== worker) return;
				this.#worker = undefined;
				this.#settle(this.#pending.splice(0), false);
				if (!this.#options.signal.aborted) this.#options.report(cause);
			});
	}

	async #drain(worker: symbol): Promise<void> {
		const { signal, read, write, isSame, report } = this.#options;
		while (this.#worker === worker && this.#pending.length) {
			if (signal.aborted) {
				this.#worker = undefined;
				this.#settle(this.#pending.splice(0), false);
				return;
			}
			const first = this.#pending[0]!;
			const end = first.kind === 'change' ? this.#pending.findIndex(({ kind }) => kind !== 'change') : 1;
			const batch = this.#pending.slice(0, end < 0 ? undefined : end);
			let ok = false;
			try {
				let result: T;
				if (first.kind === 'change') {
					const next = this.#apply(batch);
					result =
						next === this.#confirmed || isSame?.(this.#confirmed, next)
							? this.#confirmed
							: await write(next);
				} else result = await first.run(this.#confirmed);
				signal.throwIfAborted();
				this.#confirmed = result;
				ok = true;
			} catch (cause) {
				if (!signal.aborted) {
					report(cause);
					// An uncertain write is read back, never retried. A failed read has no write to reconcile.
					if (first.kind !== 'read') {
						try {
							const recovered = await read();
							signal.throwIfAborted();
							this.#confirmed = recovered;
						} catch (readError) {
							if (!signal.aborted) report(readError);
						}
					}
				}
			}
			this.#pending.splice(0, batch.length);
			// An idle watcher or a settled caller can submit a new operation immediately.
			if (!this.#pending.length) this.#worker = undefined;
			this.#settle(batch, ok);
		}
	}

	#apply(operations: readonly Operation<T>[]): T {
		return operations.reduce(
			(value, operation) => (operation.kind === 'change' ? operation.apply(value) : value),
			this.#confirmed,
		);
	}

	#publish(): void {
		this.state.value = this.#apply(this.#pending);
	}

	#settle(batch: readonly Operation<T>[], ok: boolean): void {
		try {
			this.#publish();
			if (ok) this.loaded.value = true;
			if (!this.#pending.length) this.busy.value = false;
		} finally {
			for (const item of batch) item.resolve(ok);
		}
	}
}
