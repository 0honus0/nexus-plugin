import { posix } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { writeSftpFile, downloadSftpFile, readSftpFile } from './workspace-sftp-streams';
import type { TransferProgress } from './workspace-transfers';
import type { Readable, Writable } from 'node:stream';
import type { FileEntryWithStats, SFTPWrapper } from 'ssh2';
import type { SshConnectionApi } from '@nexus-terminal/ssh/ssh-api';
import type { FileEntry, RemoteDirectory } from '../shared/workspace-file-types';
import type { FileMutation } from '../shared/workspace-file-http-types';
import { searchRemoteFiles, type DirectorySearchOptions, type DirectorySearchResult } from './workspace-file-search';
import { WorkspaceError } from './workspace-error';
import { transferWorkspaceFiles, removeWorkspaceTree, optionalStat } from './workspace-file-transfer';
import type { FileTransfer } from '../shared/workspace-file-operation-types';
import {
	confirmedSftpStatus,
	isDirectoryChild,
	isSftpClosed,
	publishSftpRename,
	resolveSftpEntries,
	runSftpBatches,
	visitSftpDirectory,
} from './workspace-sftp-directory';

const editorWrites = new Map<string, Promise<void>>();

function projectEntry(parent: string, { filename, attrs }: FileEntryWithStats): FileEntry {
	return {
		name: filename,
		path: posix.join(parent, filename),
		kind: attrs.isDirectory() ? 'directory' : attrs.isSymbolicLink() ? 'link' : attrs.isFile() ? 'file' : 'other',
		size: attrs.size,
		modifiedAt: attrs.mtime * 1000,
		mode: attrs.mode,
	};
}

async function occupied(sftp: SFTPWrapper, path: string) {
	return (await optionalStat(sftp, path)) !== undefined;
}

async function absent(sftp: SFTPWrapper, path: string) {
	if (await occupied(sftp, path)) throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
}

async function verifyText(sftp: SFTPWrapper, path: string, expected: string, signal: AbortSignal) {
	const hash = createHash('sha256');
	let bytes = 0;
	for await (const chunk of readSftpFile(sftp, path, { signal })) {
		bytes += chunk.length;
		if (bytes > 2 * 1024 * 1024) throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
		hash.update(chunk);
	}
	if (hash.digest('hex') !== expected) throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
}

/** One lazily opened SFTP channel per SSH session. File streams have independent cancellation. */
export class WorkspaceFiles {
	#channel?: Promise<SFTPWrapper>;
	#disposed = false;
	#transfers = new AbortController();
	readonly #pending = new Set<Promise<unknown>>();

	constructor(
		private readonly connection: SshConnectionApi,
		private readonly onTransfers: (count: number) => void = () => {},
		private readonly serverIdentity = connection.id,
	) {}

	async #client() {
		if (this.#disposed) throw new WorkspaceError('WORKSPACE_SESSION_NOT_FOUND', 404);
		this.#channel ??= this.connection
			.sftp()
			.then((sftp) => {
				if (this.#disposed) {
					sftp.end();
					throw new WorkspaceError('WORKSPACE_SESSION_NOT_FOUND', 404);
				}
				sftp.once('close', () => {
					this.#channel = undefined;
				});
				return sftp;
			})
			.catch((error) => {
				this.#channel = undefined;
				throw error;
			});
		return this.#channel;
	}

	async #publishEdit(sftp: SFTPWrapper, path: string, temporary: string, hash: string, signal: AbortSignal) {
		const key = JSON.stringify([this.serverIdentity, posix.normalize(path)]);
		const write = (editorWrites.get(key) ?? Promise.resolve()).then(async () => {
			signal.throwIfAborted();
			const attrs = await promisify(sftp.lstat.bind(sftp))(path);
			if (!attrs.isFile()) throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
			const staged = await promisify(sftp.lstat.bind(sftp))(temporary);
			if (staged.uid !== attrs.uid || staged.gid !== attrs.gid)
				await promisify(sftp.chown.bind(sftp))(temporary, attrs.uid, attrs.gid);
			await promisify(sftp.chmod.bind(sftp))(temporary, attrs.mode & 0o777);
			await verifyText(sftp, path, hash, signal);
			signal.throwIfAborted();
			try {
				await promisify(sftp.ext_openssh_rename.bind(sftp))(temporary, path);
			} catch (cause) {
				const status = confirmedSftpStatus(sftp, cause);
				if (
					status === 8 ||
					(cause instanceof Error && cause.message === 'Server does not support this extended request')
				)
					throw new WorkspaceError('WORKSPACE_ATOMIC_SAVE_UNAVAILABLE', 501);
				if (status === undefined) throw new WorkspaceError('WORKSPACE_TRANSFER_UNKNOWN', 409);
				throw cause;
			}
		});
		const settled = write.catch(() => {});
		editorWrites.set(key, settled);
		try {
			await write;
		} catch (cause) {
			if ((cause as { code?: number }).code === 2) throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
			throw cause;
		} finally {
			if (editorWrites.get(key) === settled) editorWrites.delete(key);
		}
	}

	/** Internal session-to-session adapter; the browser never receives raw SFTP capabilities. */
	async withTransfer<T>(signal: AbortSignal, action: (sftp: SFTPWrapper, signal: AbortSignal) => Promise<T>) {
		const combined = AbortSignal.any([signal, this.#transfers.signal]);
		const task = (async () => {
			combined.throwIfAborted();
			const sftp = await this.#client();
			combined.throwIfAborted();
			return action(sftp, combined);
		})();
		this.#pending.add(task);
		this.onTransfers(this.#pending.size);
		try {
			return await task;
		} finally {
			this.#pending.delete(task);
			this.onTransfers(this.#pending.size);
		}
	}

	async cancelTransfers() {
		this.#transfers.abort();
		await Promise.allSettled([...this.#pending]);
		if (!this.#disposed) this.#transfers = new AbortController();
	}

	transferTo(
		target: Pick<WorkspaceFiles, 'withTransfer'>,
		input: FileTransfer,
		signal: AbortSignal,
		sameServer = false,
		progress?: TransferProgress,
		native?: Parameters<typeof transferWorkspaceFiles>[4]['native'],
		requireNative = false,
	) {
		return this.withTransfer(signal, (source, signal) =>
			target.withTransfer(signal, (destination, signal) =>
				transferWorkspaceFiles(source, destination, input.paths, input.destination, {
					...input,
					sameServer,
					progress,
					native,
					requireNative,
					signal,
				}),
			),
		);
	}

	async chmod(paths: string[], mode: number, signal: AbortSignal) {
		signal.throwIfAborted();
		const sftp = await this.#client();
		const targets = new Set(await runSftpBatches(sftp, paths, promisify(sftp.realpath.bind(sftp)), signal));
		const levels = new Map<number, string[]>();
		for (const target of targets) {
			const depth = target.split('/').filter(Boolean).length;
			const siblings = levels.get(depth);
			if (siblings) siblings.push(target);
			else levels.set(depth, [target]);
		}
		const chmod = promisify(sftp.chmod.bind(sftp));
		// Finish children before changing permissions on their ancestors.
		for (const [, level] of [...levels].sort(([a], [b]) => b - a))
			await runSftpBatches(sftp, level, (target) => chmod(target, mode), signal);
	}

	async resolveEntry(path: string, signal: AbortSignal): Promise<FileEntry> {
		const sftp = await this.#client();
		signal.throwIfAborted();
		const resolved = await promisify(sftp.realpath.bind(sftp))(path);
		signal.throwIfAborted();
		const attrs = await promisify(sftp.stat.bind(sftp))(resolved);
		signal.throwIfAborted();
		return projectEntry(posix.dirname(resolved), { filename: posix.basename(resolved), attrs, longname: '' });
	}

	async remove(paths: string[], signal: AbortSignal) {
		signal.throwIfAborted();
		const sftp = await this.#client();
		const targets = [...new Set(await resolveSftpEntries(sftp, paths, signal, true))];
		const roots = targets.filter(
			(path) => !targets.some((parent) => parent !== path && path.startsWith(parent + '/')),
		);
		await runSftpBatches(sftp, roots, (path) => removeWorkspaceTree(sftp, path, signal), signal);
	}

	async #readDirectory<Result>(
		path: string,
		signal: AbortSignal | undefined,
		read: (sftp: SFTPWrapper, location: string, canonical: Promise<string>) => Promise<Result>,
	): Promise<Result> {
		signal?.throwIfAborted();
		const sftp = await this.#client();
		signal?.throwIfAborted();
		if (isSftpClosed(sftp)) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
		const canonical = promisify(sftp.realpath.bind(sftp))(path);
		if (posix.isAbsolute(path) && posix.normalize(path) === path) {
			const [resolved, directory] = await Promise.allSettled([canonical, read(sftp, path, canonical)]);
			signal?.throwIfAborted();
			if (resolved.status === 'rejected') throw resolved.reason;
			if (directory.status === 'fulfilled') return directory.value;
			if (resolved.value === path) throw directory.reason;
		}
		return read(sftp, await canonical, canonical);
	}

	list(path: string, signal?: AbortSignal): Promise<RemoteDirectory> {
		return this.#readDirectory(path, signal, async (sftp, location, canonical) => {
			const entries: FileEntry[] = [];
			await visitSftpDirectory(
				sftp,
				location,
				async (page) => {
					const parent = await canonical;
					signal?.throwIfAborted();
					for (const entry of page)
						if (isDirectoryChild(entry.filename)) entries.push(projectEntry(parent, entry));
					return false;
				},
				signal,
			);
			return { path: await canonical, entries };
		});
	}

	async hasDestinationConflict(
		directory: string,
		sources: readonly string[],
		{ signal, mergeDirectories = false }: { signal: AbortSignal | undefined; mergeDirectories?: boolean },
	): Promise<boolean> {
		signal?.throwIfAborted();
		const sftp = await this.#client();
		signal?.throwIfAborted();
		if (isSftpClosed(sftp)) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
		const root = await promisify(sftp.stat.bind(sftp))(directory);
		if (!root.isDirectory()) throw new WorkspaceError('WORKSPACE_NOT_A_DIRECTORY');
		const prefix = directory.replace(/\/+$/, '') + '/';
		const names = [...new Set(sources.map((path) => posix.basename(path)))].filter(isDirectoryChild);
		let conflict = false;
		await runSftpBatches(
			sftp,
			names,
			async (name) => {
				if (conflict) return;
				const entry = await optionalStat(sftp, prefix + name);
				conflict ||= !!entry && (!mergeDirectories || !entry.isDirectory());
			},
			signal,
		);
		return conflict;
	}

	search(path: string, query: string, signal: AbortSignal) {
		return searchRemoteFiles(
			(remote, options) => this.#scanDirectory(remote, options, signal),
			path,
			query,
			signal,
		);
	}

	#scanDirectory(path: string, options: DirectorySearchOptions, signal: AbortSignal): Promise<DirectorySearchResult> {
		return this.#readDirectory(path, signal, async (sftp, location, canonical) => {
			const matches: FileEntry[] = [];
			const directories: string[] = [];
			let moreMatches = false;
			let moreDirectories = false;
			await visitSftpDirectory(
				sftp,
				location,
				async (page) => {
					const parent = await canonical;
					signal.throwIfAborted();
					for (const entry of page) {
						const { filename, attrs } = entry;
						if (!isDirectoryChild(filename)) continue;
						if (options.matches(filename)) {
							if (matches.length === options.matchLimit) {
								moreMatches = true;
								return true;
							}
							matches.push(projectEntry(parent, entry));
						}
						if (attrs.isDirectory()) {
							if (directories.length < options.directoryLimit)
								directories.push(posix.join(parent, filename));
							else moreDirectories = true;
						}
					}
					return false;
				},
				signal,
			);
			return { path: await canonical, matches, directories, moreMatches, moreDirectories };
		});
	}

	async mutate(input: FileMutation, signal: AbortSignal) {
		signal.throwIfAborted();
		const sftp = await this.#client();
		signal.throwIfAborted();
		if (isSftpClosed(sftp)) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
		if (input.operation === 'mkdir') await promisify(sftp.mkdir.bind(sftp))(input.path);
		else if (input.operation === 'file') {
			const handle = await new Promise<Buffer>((resolve, reject) => {
				sftp.open(input.path, 'wx', 0o600, (error, handle) => (error ? reject(error) : resolve(handle)));
			});
			await promisify(sftp.close.bind(sftp))(handle);
		} else if (input.operation === 'rename') {
			await absent(sftp, input.destination);
			signal.throwIfAborted();
			await promisify(sftp.rename.bind(sftp))(input.path, input.destination);
		} else {
			const path = (await resolveSftpEntries(sftp, [input.path], signal))[0]!;
			const attrs = await promisify(sftp.lstat.bind(sftp))(path);
			signal.throwIfAborted();
			if (attrs.isDirectory()) await promisify(sftp.rmdir.bind(sftp))(path);
			else await promisify(sftp.unlink.bind(sftp))(path);
		}
	}

	async stat(path: string) {
		const sftp = await this.#client();
		const attrs = await promisify(sftp.stat.bind(sftp))(path);
		if (!attrs.isFile()) throw new WorkspaceError('WORKSPACE_NOT_A_FILE', 400);
		return { size: attrs.size };
	}

	upload(
		path: string,
		source: Readable,
		signal: AbortSignal,
		progress?: TransferProgress,
		size?: number,
		overwrite = false,
		expectedHash?: string,
		skipExisting = false,
	) {
		return this.withTransfer(signal, async (sftp, signal): Promise<void | 'skipped'> => {
			if (!overwrite && (await occupied(sftp, path))) {
				signal.throwIfAborted();
				if (skipExisting) return 'skipped';
				throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
			}
			const temporary = posix.join(posix.dirname(path), '.nexus-upload-' + randomUUID());
			const backup = temporary + '.previous';
			let previous = false,
				published = false,
				preserve = false;
			try {
				progress?.update({ state: 'transferring', method: 'http', currentFile: posix.basename(path) });
				await writeSftpFile(sftp, temporary, source, {
					signal,
					size,

					progress: (bytes) => progress?.update({ bytes }),
				});
				signal.throwIfAborted();
				if (!overwrite && (await occupied(sftp, path))) {
					signal.throwIfAborted();
					if (skipExisting) return 'skipped';
					throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
				}
				signal.throwIfAborted();
				progress?.update({ state: 'committing' });
				if (expectedHash) {
					await this.#publishEdit(sftp, path, temporary, expectedHash, signal);
					published = true;
					return;
				}
				if (overwrite) {
					try {
						const attrs = await promisify(sftp.lstat.bind(sftp))(path);
						if (attrs.isDirectory()) throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
						signal.throwIfAborted();
						await publishSftpRename(sftp, path, backup);
						previous = true;
					} catch (cause) {
						if (confirmedSftpStatus(sftp, cause) !== 2) throw cause;
					}
				}
				signal.throwIfAborted();
				await publishSftpRename(sftp, temporary, path);
				published = true;
			} catch (cause) {
				if (cause instanceof WorkspaceError && cause.code === 'WORKSPACE_TRANSFER_UNKNOWN') {
					preserve = true;
				} else if (previous) {
					try {
						await publishSftpRename(sftp, backup, path);
					} catch {
						preserve = true;
						throw new WorkspaceError('WORKSPACE_TRANSFER_ROLLBACK_FAILED', 409);
					}
				}
				throw cause;
			} finally {
				if (!isSftpClosed(sftp)) {
					const unlink = promisify(sftp.unlink.bind(sftp));
					if (!preserve && !published) await unlink(temporary).catch(() => {});
					if (previous && published) {
						await unlink(backup).catch((cause: unknown) => {
							if (confirmedSftpStatus(sftp, cause) !== 2)
								throw new WorkspaceError('WORKSPACE_TRANSFER_UNKNOWN', 409);
						});
					}
				}
			}
		});
	}

	download(
		path: string,
		destination: Writable,
		signal: AbortSignal,
		progress?: TransferProgress,
		range?: { start: number; end: number },
	) {
		return this.withTransfer(signal, async (sftp, signal) => {
			progress?.update({ state: 'transferring', method: 'http' });
			await downloadSftpFile(sftp, path, destination, {
				signal,
				...range,

				progress: (bytes) => progress?.update({ bytes }),
			});
		});
	}

	async dispose() {
		if (this.#disposed) return;
		this.#disposed = true;
		await this.cancelTransfers();
		const sftp = await this.#channel?.catch(() => undefined);
		sftp?.end();
	}
}
