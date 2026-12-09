import { posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import PQueue from 'p-queue';
import { readSftpFile, writeSftpFile } from './workspace-sftp-streams';
import type { TransferProgress } from './workspace-transfers';
import type { SFTPWrapper } from 'ssh2';
import { WorkspaceError } from './workspace-error';
import {
	confirmedSftpStatus,
	isDirectoryChild,
	isSftpClosed,
	resolveSftpEntries,
	runSftpBatches,
} from './workspace-sftp-directory';

/** Every transport writes a private stage. Verify before publishing; only confirmed pre-dispatch failures may relay. */
export async function transferWorkspaceFiles(
	source: SFTPWrapper,
	destination: SFTPWrapper,
	paths: string[],
	directory: string,
	options: {
		move: boolean;
		overwrite: boolean;
		signal: AbortSignal;
		sameServer?: boolean;
		progress?: TransferProgress;
		requireNative?: boolean;
		native?: (
			stage: string,
			paths: string[],
			filesOnly: boolean,
			progress: (bytes: number) => void,
		) => Promise<{ state: 'copied'; method: 'rsync' | 'scp' | 'local' } | { state: 'unavailable'; reason: string }>;
	},
) {
	const { signal, overwrite, move, progress } = options;
	const sameServer = source === destination || options.sameServer;
	// Keep staging paths below their private root; do not reinterpret symlink/.. traversal.
	if (paths.some((path) => !posix.isAbsolute(path) || path.split('/').some((part) => part === '.' || part === '..')))
		throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
	paths = paths.map((path) => posix.normalize(path));
	if (paths.some((path) => posix.resolve(path) === '/')) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
	progress?.update({ state: 'preparing' });
	const directMove = move && source === destination && !options.requireNative;
	const [root, sources] = await readSftpPair(
		promisify(destination.realpath.bind(destination))(directory).catch((cause: unknown) => {
			if ((cause as { code?: number })?.code !== 2) throw cause;
			throw new WorkspaceError('WORKSPACE_NOT_A_DIRECTORY', 404);
		}),
		directMove ? resolveSftpEntries(source, paths, signal) : Promise.resolve(paths),
	);
	signal.throwIfAborted();
	const rootAttributes = await promisify(destination.lstat.bind(destination))(root);
	if (!rootAttributes.isDirectory()) throw new WorkspaceError('WORKSPACE_NOT_A_DIRECTORY');
	const unique = [...new Set(sources)];
	const selected = unique.filter((p) => !unique.some((parent) => parent !== p && p.startsWith(parent + '/')));
	if (new Set(selected.map((p) => posix.basename(p))).size !== selected.length)
		throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
	if (
		sameServer &&
		selected.some((p) => root === p || root.startsWith(p + '/') || posix.join(root, posix.basename(p)) === p)
	)
		throw new WorkspaceError('WORKSPACE_TRANSFER_SAME_PATH', 409);
	if (directMove && (await renameWorkspaceFiles(source, selected, root, signal, progress))) return;
	const plan: { from: string; relative: string; attrs: Awaited<ReturnType<typeof stat>>; link?: string }[] = [];

	const scanning = new PQueue({ concurrency: 8 });
	let scanFailure: unknown;

	const schedule = (from: string, relative: string, followLink = false) => {
		void scanning
			.add(() => scan(from, relative, followLink))
			.catch((cause) => {
				scanFailure ??= cause;
			});
	};

	async function scan(from: string, relative: string, followLink: boolean) {
		if (scanFailure) return;
		signal.throwIfAborted();
		if (plan.length >= 100000) throw new WorkspaceError('WORKSPACE_TRANSFER_LIMIT', 409);
		let attrs = await stat(source, from);
		let link: string | undefined;
		if (followLink && attrs.isSymbolicLink()) {
			link = from;
			from = await promisify(source.realpath.bind(source))(link);
			attrs = await stat(source, from);
			if (
				sameServer &&
				(from === posix.join(root, relative) ||
					(attrs.isDirectory() && (root === from || root.startsWith(from + '/'))))
			)
				throw new WorkspaceError('WORKSPACE_TRANSFER_SAME_PATH', 409);
		}
		if (!attrs.isDirectory() && !attrs.isFile() && !attrs.isSymbolicLink())
			throw new WorkspaceError('WORKSPACE_FILE_KIND_UNSUPPORTED');
		const previous = await optionalStat(destination, posix.join(root, relative));
		if (
			previous &&
			!(attrs.isDirectory() && previous.isDirectory()) &&
			(!overwrite || attrs.isDirectory() || previous.isDirectory())
		)
			throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
		plan.push({ from, relative, attrs, link });
		if (attrs.isDirectory())
			for (const { filename } of await promisify(source.readdir.bind(source))(from)) {
				if (filename === '.' || filename === '..') continue;
				if (!isDirectoryChild(filename)) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
				schedule(posix.join(from, filename), posix.join(relative, filename));
			}
	}

	// Copy follows a selected link as content. Recursive copies preserve their own link entries.
	for (const path of selected) schedule(path, posix.basename(path), !move);
	await scanning.onIdle();
	if (scanFailure) throw scanFailure;
	const followsLinks = plan.some((item) => item.link !== undefined);
	const nativeTransfer = followsLinks ? undefined : options.native;
	if (options.requireNative && !nativeTransfer)
		throw new WorkspaceError('WORKSPACE_TRANSFER_METHOD_UNAVAILABLE', 409);
	let preserveStage = false;
	let published = false;
	const createdDirectories: { path: string; mode: number }[] = [];
	const stage = posix.join(root, '.nexus-copy-' + randomUUID());
	const rename = promisify(destination.rename.bind(destination));
	const unlink = promisify(destination.unlink.bind(destination));

	async function publishRename(from: string, to: string) {
		try {
			await rename(from, to);
		} catch (cause) {
			if (confirmedSftpStatus(destination, cause) !== undefined) throw cause;
			// The server may already have moved the previous destination into the stage.
			preserveStage = true;
			throw new WorkspaceError('WORKSPACE_TRANSFER_UNKNOWN', 409);
		}
	}

	await mkdir(destination, stage);
	try {
		const totalBytes = plan.reduce((sum, item) => sum + (item.attrs.isFile() ? item.attrs.size : 0), 0);
		progress?.update({
			totalBytes,
			totalItems: plan.length,
			state: nativeTransfer ? 'connecting' : 'transferring',
			method: nativeTransfer ? undefined : 'sftp',
		});
		const native = await nativeTransfer?.(
			stage,
			selected,
			plan.every((item) => item.attrs.isFile()),
			(bytes) => progress?.update({ state: 'transferring', bytes: Math.min(bytes, totalBytes) }),
		);
		if (native?.state === 'copied')
			progress?.update({ state: 'transferring', method: native.method, bytes: totalBytes });
		else {
			if (options.requireNative) throw new WorkspaceError('WORKSPACE_TRANSFER_METHOD_UNAVAILABLE', 409);
			progress?.update({ state: 'transferring', method: 'sftp', fallback: !!native });
			for (const item of plan)
				if (item.attrs.isDirectory()) await mkdir(destination, posix.join(stage, item.relative));
			const queue = new PQueue({ concurrency: 3 });
			let bytes = 0,
				completed = 0,
				failure: unknown;
			const work = plan
				.filter((item) => !item.attrs.isDirectory())
				.map((item) =>
					queue
						.add(async () => {
							if (failure) return;
							signal.throwIfAborted();
							const target = posix.join(stage, item.relative);
							progress?.update({ currentFile: item.relative });
							if (item.attrs.isSymbolicLink())
								await promisify(destination.symlink.bind(destination))(
									await promisify(source.readlink.bind(source))(item.from),
									target,
								);
							else {
								let previous = 0;
								await writeSftpFile(destination, target, readSftpFile(source, item.from, { signal }), {
									signal,
									mode: item.attrs.mode & 0o777,
									size: item.attrs.size,

									progress(confirmed) {
										bytes += confirmed - previous;
										previous = confirmed;
										progress?.update({ bytes });
									},
								});
							}
							progress?.update({ completedItems: ++completed });
						})
						.catch((cause) => {
							failure ??= cause;
						}),
				);
			await Promise.all(work);
			if (failure) throw failure;
		}
		// Native tools and relay share the same verification/publication semantics.
		await runSftpBatches(
			destination,
			plan,
			async (item) => {
				const target = posix.join(stage, item.relative);
				const [after, copied] = await readSftpPair(stat(source, item.from), stat(destination, target));
				if (
					(item.link && (await promisify(source.realpath.bind(source))(item.link)) !== item.from) ||
					after.size !== item.attrs.size ||
					after.mtime !== item.attrs.mtime ||
					copied.isDirectory() !== item.attrs.isDirectory() ||
					copied.isSymbolicLink() !== item.attrs.isSymbolicLink() ||
					(item.attrs.isFile() && copied.size !== item.attrs.size)
				)
					throw new WorkspaceError('WORKSPACE_TRANSFER_SOURCE_CHANGED', 409);
				if (item.attrs.isFile()) {
					await promisify(destination.chmod.bind(destination))(target, item.attrs.mode & 0o777);
					await promisify(destination.utimes.bind(destination))(target, item.attrs.atime, item.attrs.mtime);
				}
			},
			signal,
		);
		progress?.update({ state: 'committing', bytes: totalBytes, completedItems: plan.length });

		// Publish only after every source has been completely staged.
		for (const item of plan) {
			signal.throwIfAborted();
			const target = posix.join(root, item.relative);
			const previous = await optionalStat(destination, target);
			if (item.attrs.isDirectory()) {
				if (previous && !previous.isDirectory()) throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
				if (!previous) {
					await mkdir(destination, target);
					published = true;
					createdDirectories.push({ path: target, mode: item.attrs.mode & 0o777 });
				}
				continue;
			}
			if (previous && (!overwrite || previous.isDirectory()))
				throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
			const backup = posix.join(stage, '.replace-' + randomUUID());
			if (previous) await publishRename(target, backup);
			try {
				await publishRename(posix.join(stage, item.relative), target);
			} catch (cause) {
				if (previous && !preserveStage) {
					try {
						await rename(backup, target);
					} catch {
						preserveStage = true;
						throw new WorkspaceError('WORKSPACE_TRANSFER_ROLLBACK_FAILED', 409);
					}
				}
				throw cause;
			}
			published = true;
			if (previous) await unlink(backup);
		}
		for (const item of createdDirectories.reverse())
			await promisify(destination.chmod.bind(destination))(item.path, item.mode);
		if (move) {
			// Verify again before deleting any source. Changed sources are retained.
			await runSftpBatches(
				source,
				plan,
				async (item) => {
					const now = await stat(source, item.from);
					if (
						now.isDirectory() !== item.attrs.isDirectory() ||
						now.isSymbolicLink() !== item.attrs.isSymbolicLink() ||
						(!now.isDirectory() && (now.size !== item.attrs.size || now.mtime !== item.attrs.mtime))
					)
						throw new WorkspaceError('WORKSPACE_TRANSFER_SOURCE_CHANGED', 409);
				},
				signal,
			);
			for (const item of [...plan].reverse()) {
				signal.throwIfAborted();
				if (item.attrs.isDirectory()) await promisify(source.rmdir.bind(source))(item.from);
				else await promisify(source.unlink.bind(source))(item.from);
				published = true;
			}
		}
	} catch (cause) {
		if (
			['REMOTE_TOOLS_TRANSFER_UNKNOWN', 'REMOTE_TOOLS_TRANSFER_CLEANUP'].includes(
				String((cause as { code?: string }).code),
			)
		)
			preserveStage = true;
		if (published && !preserveStage) throw new WorkspaceError('WORKSPACE_TRANSFER_UNKNOWN', 409);
		throw cause;
	} finally {
		if (!preserveStage) await removeWorkspaceTree(destination, stage).catch(() => {});
	}
}

async function renameWorkspaceFiles(
	sftp: SFTPWrapper,
	paths: string[],
	root: string,
	signal: AbortSignal,
	progress?: TransferProgress,
): Promise<boolean> {
	const moves = await runSftpBatches(
		sftp,
		paths,
		async (from) => {
			const to = posix.join(root, posix.basename(from));
			const [attrs, existing] = await readSftpPair(stat(sftp, from), optionalStat(sftp, to));
			if (!attrs.isFile() && !attrs.isDirectory() && !attrs.isSymbolicLink())
				throw new WorkspaceError('WORKSPACE_FILE_KIND_UNSUPPORTED');
			return { from, to, attrs, existing };
		},
		signal,
	);
	if (moves.some(({ existing }) => existing)) return false;
	signal.throwIfAborted();
	const rename = promisify(sftp.rename.bind(sftp));
	const moved: typeof moves = [];
	let pending: (typeof moves)[number] | undefined;
	progress?.update({ state: 'committing', method: 'sftp', totalBytes: 0, totalItems: moves.length });
	try {
		for (const item of moves) {
			signal.throwIfAborted();
			pending = item;
			await rename(item.from, item.to);
			pending = undefined;
			moved.push(item);
			progress?.update({ completedItems: moved.length });
		}
		return true;
	} catch (cause) {
		const code = (cause as { code?: unknown } | null)?.code;
		if (pending && (isSftpClosed(sftp) || (code !== 'EXDEV' && confirmedSftpStatus(sftp, cause) === undefined)))
			throw new WorkspaceError('WORKSPACE_TRANSFER_UNKNOWN', 409);
		try {
			for (const { from, to, attrs } of moved.reverse()) {
				if (isSftpClosed(sftp)) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
				const [original, destination] = await readSftpPair(optionalStat(sftp, from), optionalStat(sftp, to));
				if (original || !matchesMoveEntry(attrs, destination))
					throw new WorkspaceError('WORKSPACE_TRANSFER_UNKNOWN', 409);
				await rename(to, from);
			}
		} catch {
			throw new WorkspaceError('WORKSPACE_TRANSFER_UNKNOWN', 409);
		}
		progress?.update({ completedItems: 0 });
		// SFTP v3 commonly reports a cross-filesystem rename as a generic failure.
		if (pending && (code === 4 || code === 'EXDEV')) {
			signal.throwIfAborted();
			const [original, destination] = await readSftpPair(
				optionalStat(sftp, pending.from),
				optionalStat(sftp, pending.to),
			);
			if (!matchesMoveEntry(pending.attrs, original)) throw new WorkspaceError('WORKSPACE_TRANSFER_UNKNOWN', 409);
			if (!destination) {
				progress?.update({ state: 'preparing', totalBytes: null });
				return false;
			}
		}
		throw cause;
	}
}

function matchesMoveEntry(
	expected: Awaited<ReturnType<typeof stat>>,
	actual: Awaited<ReturnType<typeof optionalStat>>,
): boolean {
	return (
		!!actual && actual.mode === expected.mode && actual.size === expected.size && actual.mtime === expected.mtime
	);
}

async function readSftpPair<Left, Right>(left: Promise<Left>, right: Promise<Right>): Promise<[Left, Right]> {
	const [first, second] = await Promise.allSettled([left, right]);
	if (first.status === 'rejected') throw first.reason;
	if (second.status === 'rejected') throw second.reason;
	return [first.value, second.value];
}

async function stat(sftp: SFTPWrapper, path: string) {
	return promisify(sftp.lstat.bind(sftp))(path);
}

export async function optionalStat(sftp: SFTPWrapper, path: string) {
	try {
		return await stat(sftp, path);
	} catch (cause) {
		if ((cause as { code?: number }).code === 2) return;
		throw cause;
	}
}

export async function removeWorkspaceTree(sftp: SFTPWrapper, path: string, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	if (isSftpClosed(sftp)) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
	const attrs = await optionalStat(sftp, path);
	if (!attrs) return;
	signal?.throwIfAborted();
	const unlink = promisify(sftp.unlink.bind(sftp));

	async function unlinkIfPresent(entry: string): Promise<void> {
		try {
			await unlink(entry);
		} catch (cause) {
			if ((cause as { code?: number }).code !== 2) throw cause;
		}
	}

	if (!attrs.isDirectory()) return unlinkIfPresent(path);
	const canonical = await promisify(sftp.realpath.bind(sftp))(path);
	if (canonical !== path) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
	signal?.throwIfAborted();
	const entries = (await promisify(sftp.readdir.bind(sftp))(path)).filter(
		({ filename }) => filename !== '.' && filename !== '..',
	);
	if (entries.some(({ filename }) => !isDirectoryChild(filename)))
		throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
	const leaves: string[] = [];
	const nested: string[] = [];
	for (const { filename, attrs } of entries)
		(attrs.isFile() || attrs.isSymbolicLink() ? leaves : nested).push(posix.join(path, filename));
	await runSftpBatches(sftp, leaves, unlinkIfPresent, signal);
	for (const child of nested) await removeWorkspaceTree(sftp, child, signal);
	signal?.throwIfAborted();
	if (isSftpClosed(sftp)) throw new WorkspaceError('WORKSPACE_SESSION_DISCONNECTED', 409);
	await promisify(sftp.rmdir.bind(sftp))(path);
}

function mkdir(sftp: SFTPWrapper, path: string) {
	return new Promise<void>((resolve, reject) =>
		sftp.mkdir(path, { mode: 0o700 }, (cause) => (cause ? reject(cause) : resolve())),
	);
}
