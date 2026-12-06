import { promisify } from 'node:util';
import type { FileEntryWithStats, SFTPWrapper } from 'ssh2';
import { WorkspaceError } from './workspace-error';

const readAheadAfter = 256;

const readAheadPages = 4;

export function isSftpClosed(sftp: SFTPWrapper): boolean {
	// ssh2 settles issued requests on channel end. Commands sent afterward may never receive a callback.
	return 'readable' in sftp && sftp.readable === false;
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
