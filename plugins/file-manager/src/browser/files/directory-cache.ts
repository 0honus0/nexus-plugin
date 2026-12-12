import type { RemoteDirectory } from '../../shared/workspace-file-types';

const directoryTtl = 5 * 60 * 1000;

export const directoryCacheLimit = 20;

const maxEntries = 20_000;

const maxBytes = 8 * 1024 * 1024;

interface Snapshot {
	listing: RemoteDirectory;
	expiresAt: number;
	bytes: number;
}

/** Directory listings belong to one SSH session and one cache generation. */
export class DirectoryCache {
	readonly #snapshots = new Map<string, Snapshot>();
	#pending?: { path: string; controller: AbortController; result: Promise<RemoteDirectory> };
	#entries = 0;
	#bytes = 0;

	constructor(
		private readonly request: (path: string, signal: AbortSignal) => Promise<RemoteDirectory>,
		private readonly lifetime: AbortSignal,
	) {}

	#remove(path: string): void {
		const cached = this.#snapshots.get(path);
		if (!cached) return;
		this.#snapshots.delete(path);
		this.#entries -= cached.listing.entries.length;
		this.#bytes -= cached.bytes;
	}

	get(path: string): RemoteDirectory | undefined {
		if (this.lifetime.aborted) return;
		const cached = this.#snapshots.get(path);
		if (!cached) return;
		if (cached.expiresAt <= performance.now()) {
			this.#remove(path);
			return;
		}
		this.#snapshots.delete(path);
		this.#snapshots.set(path, cached);
		return cached.listing;
	}

	#store(listing: RemoteDirectory): void {
		const count = listing.entries.length;
		this.#remove(listing.path);
		if (count > maxEntries) return;
		const size = listing.entries.reduce(
			(total, entry) => total + 160 + 2 * (entry.name.length + entry.path.length),
			2 * listing.path.length,
		);
		if (size > maxBytes) return;

		while (
			this.#snapshots.size >= directoryCacheLimit ||
			this.#entries + count > maxEntries ||
			this.#bytes + size > maxBytes
		) {
			const oldest = this.#snapshots.keys().next().value;
			if (oldest === undefined) break;
			this.#remove(oldest);
		}
		this.#snapshots.set(listing.path, { listing, expiresAt: performance.now() + directoryTtl, bytes: size });
		this.#entries += count;
		this.#bytes += size;
	}

	read(path: string): Promise<RemoteDirectory> {
		if (this.lifetime.aborted) return Promise.reject(this.lifetime.reason);
		this.cancelExcept(path);
		const cached = this.get(path);
		if (cached) return Promise.resolve(cached);
		if (this.#pending) return this.#pending.result;

		const controller = new AbortController();
		const signal = AbortSignal.any([this.lifetime, controller.signal]);
		const result = Promise.resolve()
			.then(() => {
				signal.throwIfAborted();
				return this.request(path, signal);
			})
			.then((listing) => {
				signal.throwIfAborted();
				this.#store(listing);
				return listing;
			})
			.finally(() => {
				if (this.#pending?.result === result) this.#pending = undefined;
			});
		this.#pending = { path, controller, result };
		return result;
	}

	cancelExcept(path?: string): void {
		if (!this.#pending || this.#pending.path === path) return;
		this.#pending.controller.abort();
		this.#pending = undefined;
	}

	invalidate(): void {
		this.cancelExcept();
		this.clear();
	}

	clear(): void {
		this.#snapshots.clear();
		this.#entries = 0;
		this.#bytes = 0;
	}
}
