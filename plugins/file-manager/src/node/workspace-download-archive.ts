import { ZipWriter } from '@zip.js/zip.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { posix } from 'node:path';
import { Readable, type Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { SFTPWrapper } from 'ssh2';
import { isArchivePathComponent, maxTreeEntries } from '../shared/workspace-transfer-http-types';
import { WorkspaceError } from './workspace-error';
import { resolveSftpEntries, runSftpBatches, visitSftpDirectory } from './workspace-sftp-directory';
import { readSftpFile } from './workspace-sftp-streams';
import type { TransferProgress } from './workspace-transfers';

interface ArchiveSelection {
	readonly paths: string[];
	readonly directory: string;
	readonly name: string;
}

function archiveSelection(paths: string[]): ArchiveSelection {
	for (const path of paths) {
		if (
			!path.startsWith('/') ||
			path
				.slice(1)
				.split('/')
				.some((name) => !name || name === '.' || name === '..' || /[\\\0]/u.test(name))
		)
			throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
	}
	const unique = new Set(paths);
	const roots = [...unique].filter((path) => {
		for (let parent = posix.dirname(path); parent !== '/'; parent = posix.dirname(parent))
			if (unique.has(parent)) return false;
		return true;
	});
	let directory = posix.dirname(roots[0]!);
	while (directory !== '/' && roots.some((path) => !path.startsWith(directory + '/')))
		directory = posix.dirname(directory);
	if (roots.some((path) => !posix.relative(directory, path).split('/').every(isArchivePathComponent)))
		throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
	return { paths: roots, directory, name: roots.length === 1 ? posix.basename(roots[0]!) + '.zip' : 'files.zip' };
}

interface Ticket extends ArchiveSelection {
	readonly session: string;
	readonly expires: number;
}

/** Short, one-use GET URLs let the browser save large archives through its download manager. */
export class WorkspaceArchiveDownloads {
	readonly #tickets = new Map<string, Ticket>();

	async prepare(sftp: SFTPWrapper, session: string, paths: string[], signal: AbortSignal) {
		const selection = archiveSelection(paths);
		const stat = promisify(sftp.lstat.bind(sftp));
		const entries = await resolveSftpEntries(sftp, selection.paths, signal);
		if (selection.paths.some((path, index) => path !== entries[index]))
			throw new WorkspaceError('WORKSPACE_FILE_KIND_UNSUPPORTED');
		const attributes = await runSftpBatches(sftp, entries, stat, signal);
		if (attributes.some((attrs) => !attrs.isFile() && !attrs.isDirectory()))
			throw new WorkspaceError('WORKSPACE_FILE_KIND_UNSUPPORTED');
		const now = Date.now();
		for (const [id, ticket] of this.#tickets) if (ticket.expires <= now) this.#tickets.delete(id);
		if (this.#tickets.size >= 128) throw new WorkspaceError('WORKSPACE_TRANSFER_LIMIT', 409);
		const ticket = randomUUID();
		this.#tickets.set(ticket, { ...selection, session, expires: now + 60_000 });
		return { ticket, name: selection.name };
	}

	get(session: string, ticket: string, consume: boolean): ArchiveSelection {
		const value = this.#tickets.get(ticket);
		if (!value || value.session !== session || value.expires <= Date.now())
			throw new WorkspaceError('WORKSPACE_TRANSFER_NOT_FOUND', 404);
		if (consume) this.#tickets.delete(ticket);
		return value;
	}

	clear(): void {
		this.#tickets.clear();
	}
}

export async function writeWorkspaceArchive(
	sftp: SFTPWrapper,
	input: ArchiveSelection,
	destination: Writable,
	signal: AbortSignal,
	progress?: TransferProgress,
): Promise<void> {
	let bytes = 0;
	let completedItems = 0;
	let totalItems = input.paths.length;
	const output = new WritableStream<Uint8Array>({
		async write(chunk) {
			signal.throwIfAborted();
			if (destination.destroyed) throw new WorkspaceError('WORKSPACE_OPERATION_FAILED');
			if (!destination.write(chunk)) await once(destination, 'drain', { signal });
			progress?.update({ bytes: (bytes += chunk.byteLength) });
		},

		close: () => void destination.end(),
	});
	const zip = new ZipWriter(output, { level: 3, useWebWorkers: false });
	const stat = promisify(sftp.lstat.bind(sftp));
	const realpath = promisify(sftp.realpath.bind(sftp));
	const paths = input.paths.map((path) => ({ path, root: true }));
	progress?.update({ state: 'transferring', method: 'http', totalItems });

	while (paths.length) {
		signal.throwIfAborted();
		const { path, root } = paths.pop()!;
		const parent = posix.dirname(path);
		if ((await realpath(parent)) !== parent) throw new WorkspaceError('WORKSPACE_FILE_KIND_UNSUPPORTED');
		signal.throwIfAborted();
		const attrs = await stat(path);
		if (!attrs.isDirectory() && !attrs.isFile()) {
			// A recursive archive never follows links or opens special files.
			if (root) throw new WorkspaceError('WORKSPACE_FILE_KIND_UNSUPPORTED');
			progress?.update({ totalItems: --totalItems });
			continue;
		}
		const name = posix.relative(input.directory, path);
		progress?.update({ currentFile: name });
		const lastModDate = new Date(attrs.mtime * 1000);
		if (attrs.isDirectory()) {
			await zip.add(name + '/', undefined, { directory: true, signal, lastModDate });
			await visitSftpDirectory(
				sftp,
				path,
				(entries) => {
					for (const { filename, attrs } of entries) {
						if (filename === '.' || filename === '..') continue;
						if (!isArchivePathComponent(filename)) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
						if (!attrs.isDirectory() && !attrs.isFile()) continue;
						if (++totalItems > maxTreeEntries) throw new WorkspaceError('WORKSPACE_TRANSFER_LIMIT', 409);
						paths.push({ path: posix.join(path, filename), root: false });
					}
					return false;
				},
				signal,
			);
		} else {
			const source = readSftpFile(sftp, path, { signal });
			const ended = finished(source, { cleanup: true }).catch(() => {});
			try {
				const entry = await zip.add(name, Readable.toWeb(source) as ReadableStream<Uint8Array>, {
					signal,
					lastModDate,
					uncompressedSize: attrs.size,
				});
				if (entry.uncompressedSize !== attrs.size)
					throw new WorkspaceError('WORKSPACE_TRANSFER_SOURCE_CHANGED', 409);
			} finally {
				source.destroy();
				await ended;
			}
		}
		progress?.update({ completedItems: ++completedItems, totalItems });
	}
	signal.throwIfAborted();
	await zip.close();
}
