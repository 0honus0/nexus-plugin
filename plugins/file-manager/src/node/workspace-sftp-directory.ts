import { posix } from 'node:path';
import { promisify } from 'node:util';
import type { FileEntryWithStats, SFTPWrapper } from 'ssh2';
import { WorkspaceError } from './workspace-error';

const readAheadAfter = 256;

const readAheadPages = 4;

export function isSftpClosed(sftp: SFTPWrapper): boolean {
	// ssh2 settles issued requests on channel end. Commands sent afterward may never receive a callback.
	return 'readable' in sftp && sftp.readable === false;
}

export function confirmedSftpStatus(sftp: SFTPWrapper, cause: unknown): number | undefined {
	const code = (cause as { code?: unknown } | null)?.code;
	// Connection failures do not confirm whether a sent mutation was applied.
	if (!isSftpClosed(sftp) && typeof code === 'number' && code !== 6 && code !== 7) return code;
}

export async function publishSftpRename(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
	try {
		await promisify(sftp.rename.bind(sftp))(from, to);
	} catch (cause) {
		if (confirmedSftpStatus(sftp, cause) !== undefined) throw cause;
		throw new WorkspaceError('WORKSPACE_TRANSFER_UNKNOWN', 409);
	}
}

/** Drain each bounded group of requests before returning a failure. */
export async function runSftpBatches<Item, Result>(
	sftp: SFTPWrapper,
	items: readonly Item[],
	request: (item: Item) => Promise<Result>,
	signal?: AbortSignal,
): Promise<Result[]> {
	const results: Result[] = [];
	for (let start = 0; start < items.length; start += 8) {
		signal?.throwIfAborted();
		if (isSftpClosed(sftp)) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
		const batch = await Promise.allSettled(items.slice(start, start + 8).map(async (item) => request(item)));
		for (const result of batch) {
			if (result.status === 'rejected') throw result.reason;
			results.push(result.value);
		}
	}
	signal?.throwIfAborted();
	return results;
}

/** Resolve the parents once while leaving the selected entries, including links, intact. */
export async function resolveSftpEntries(
	sftp: SFTPWrapper,
	paths: readonly string[],
	signal: AbortSignal,
	ignoreMissingParents = false,
) {
	const entries = paths.map((path) => ({ parent: posix.dirname(path), name: posix.basename(path) }));
	if (entries.some(({ name }) => !isDirectoryChild(name))) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
	const parents = [...new Set(entries.map(({ parent }) => parent))];
	const realpath = promisify(sftp.realpath.bind(sftp));
	const canonical = await runSftpBatches(
		sftp,
		parents,
		async (parent) => {
			try {
				const path = await realpath(parent);
				if (!posix.isAbsolute(path)) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
				return path;
			} catch (cause) {
				if (!ignoreMissingParents || (cause as { code?: number }).code !== 2) throw cause;
			}
		},
		signal,
	);
	const directories = new Map(parents.map((parent, index) => [parent, canonical[index]]));
	return entries.flatMap(({ parent, name }) => {
		const directory = directories.get(parent);
		return directory === undefined ? [] : [posix.join(directory, name)];
	});
}

/** A true result stops visiting pages. Issued requests settle before CLOSE. */
export async function visitSftpDirectory(
	sftp: SFTPWrapper,
	path: string,
	visit: (entries: FileEntryWithStats[]) => boolean | Promise<boolean>,
	signal?: AbortSignal,
): Promise<void> {
	const open = promisify(sftp.opendir.bind(sftp));
	const read = promisify(sftp.readdir.bind(sftp));
	const close = promisify(sftp.close.bind(sftp));

	function assertOpen(): void {
		signal?.throwIfAborted();
		if (isSftpClosed(sftp)) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
	}

	assertOpen();
	const handle = await open(path);
	const pending: Promise<FileEntryWithStats[] | undefined>[] = [];
	let eof = false;
	let count = 0;
	let failed = false;

	function requestPage() {
		const request = read(handle).catch((cause: unknown) => {
			if ((cause as { code?: number }).code === 1) {
				eof = true;
				return undefined;
			}
			throw cause;
		});
		void request.catch(() => {});
		return request;
	}

	try {
		for (;;) {
			assertOpen();
			const window = count >= readAheadAfter ? readAheadPages : 1;
			while (!eof && pending.length < window) pending.push(requestPage());
			const next = pending.shift();
			if (!next) break;
			// SFTP responses may arrive out of order. Consume in issue order and
			// retain payloads from already issued reads when EOF stops refilling.
			const entries = await next;
			signal?.throwIfAborted();
			if (!entries) continue;
			count += entries.length;
			if (await visit(entries)) break;
		}
	} catch (cause) {
		failed = true;
		throw cause;
	} finally {
		await Promise.allSettled(pending);
		try {
			if (!isSftpClosed(sftp)) await close(handle);
		} catch (cause) {
			if (!failed) throw cause;
		}
	}
	signal?.throwIfAborted();
}

/** A server name is a single child of the directory being listed. */
export function isDirectoryChild(name: string): boolean {
	return !!name && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0');
}
