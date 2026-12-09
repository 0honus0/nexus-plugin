import busboy from 'busboy';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { SFTPWrapper } from 'ssh2';
import type { z } from 'zod';
import { FolderUploadManifestSchema, maxTreeEntries } from '../shared/workspace-transfer-http-types';
import { WorkspaceError } from './workspace-error';
import { optionalStat, removeWorkspaceTree } from './workspace-file-transfer';
import { writeSftpFile } from './workspace-sftp-streams';
import type { TransferProgress } from './workspace-transfers';
import { isSftpClosed, publishSftpRename, runSftpBatches } from './workspace-sftp-directory';

type FolderManifest = z.output<typeof FolderUploadManifestSchema>;

function planFolder({ entries }: FolderManifest) {
	const paths = new Map(entries.map((entry) => [entry.path, entry.kind] as const));
	if (paths.size !== entries.length) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
	const roots: string[] = [];
	const rootDirectories: string[] = [];
	const directories: string[] = [];
	const files: Extract<FolderManifest['entries'][number], { kind: 'file' }>[] = [];
	let totalBytes = 0;
	for (const entry of entries) {
		const parent = posix.dirname(entry.path);
		if (parent === '.') roots.push(entry.path);
		else if (paths.get(parent) !== 'directory') throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
		if (entry.kind === 'directory') {
			(parent === '.' ? rootDirectories : directories).push(entry.path);
		} else {
			files.push(entry);
			totalBytes += entry.size;
		}
	}
	if (!rootDirectories.length || !Number.isSafeInteger(totalBytes))
		throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
	// A parent's string is always shorter than its children's strings.
	directories.sort((a, b) => a.length - b.length);
	return { roots, rootDirectories, directories, files, totalBytes };
}

async function directoryRoot(sftp: SFTPWrapper, directory: string, signal: AbortSignal) {
	signal.throwIfAborted();
	const root = await promisify(sftp.realpath.bind(sftp))(directory);
	const attrs = await optionalStat(sftp, root);
	signal.throwIfAborted();
	if (directory !== root || !posix.isAbsolute(root) || !attrs?.isDirectory())
		throw new WorkspaceError('WORKSPACE_NOT_A_DIRECTORY');
	return root;
}

async function verifyParent(sftp: SFTPWrapper, path: string, signal: AbortSignal) {
	const directory = posix.dirname(path);
	const resolved = await promisify(sftp.realpath.bind(sftp))(directory);
	signal.throwIfAborted();
	if (resolved !== directory) throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
}

export async function preflightFolderUpload(
	sftp: SFTPWrapper,
	directory: string,
	manifest: FolderManifest,
	signal: AbortSignal,
) {
	const plan = planFolder(manifest);
	const root = await directoryRoot(sftp, directory, signal);
	return folderConflicts(sftp, root, plan, signal);
}

async function folderConflicts(
	sftp: SFTPWrapper,
	root: string,
	{ rootDirectories, directories, files }: ReturnType<typeof planFolder>,
	signal: AbortSignal,
) {
	const missing = new Set<string>();
	const parents = new Map<string, Promise<void>>();

	function checkParent(target: string) {
		const directory = posix.dirname(target);
		let checked = parents.get(directory);
		if (!checked) {
			checked = verifyParent(sftp, target, signal);
			parents.set(directory, checked);
		}
		return checked;
	}

	for (const path of [...rootDirectories, ...directories]) {
		signal.throwIfAborted();
		let attrs;
		if (!missing.has(posix.dirname(path))) {
			const target = posix.join(root, path);
			await checkParent(target);
			attrs = await optionalStat(sftp, target);
		}
		if (attrs && !attrs.isDirectory()) throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
		if (!attrs) missing.add(path);
	}
	const matches = await runSftpBatches(
		sftp,
		files,
		async ({ path }) => {
			if (missing.has(posix.dirname(path))) return;
			const target = posix.join(root, path);
			await checkParent(target);
			signal.throwIfAborted();
			const attrs = await optionalStat(sftp, target);
			if (!attrs) return;
			if (!attrs.isFile()) throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
			return path;
		},
		signal,
	);
	return { conflicts: matches.filter((path) => path !== undefined) };
}

export async function uploadWorkspaceFolder(
	sftp: SFTPWrapper,
	directory: string,
	source: Readable,
	contentType: string,
	signal: AbortSignal,
	progress?: TransferProgress,
): Promise<void> {
	const root = await directoryRoot(sftp, directory, signal);
	const rename = promisify(sftp.rename.bind(sftp));
	const temporary = posix.join(root, '.nexus-upload-' + randomUUID());
	const staged = posix.join(temporary, 'data');
	let parser: ReturnType<typeof busboy>;
	try {
		parser = busboy({
			headers: { 'content-type': contentType },
			limits: { fields: 2, fieldSize: 16 * 1024 * 1024, files: maxTreeEntries + 1, parts: maxTreeEntries + 2 },
		});
	} catch {
		throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
	}
	const controller = new AbortController();
	const active = AbortSignal.any([controller.signal, signal]);
	let plan: ReturnType<typeof planFolder> | undefined;
	let stageCreated = false;
	let preserveStage = false;
	let written = 0;
	let bytes = 0;
	let completedItems = 0;
	let work = Promise.resolve();

	function mkdir(path: string) {
		return new Promise<void>((resolve, reject) =>
			sftp.mkdir(path, { mode: 0o700 }, (cause) => (cause ? reject(cause) : resolve())),
		);
	}

	function enqueue(action: () => Promise<void>) {
		work = work
			.then(async () => {
				active.throwIfAborted();
				await action();
			})
			.catch((cause) => controller.abort(cause));
	}

	function rejectExtraParts() {
		controller.abort(new WorkspaceError('WORKSPACE_INVALID_REQUEST'));
	}

	parser.on('partsLimit', rejectExtraParts);
	parser.on('fieldsLimit', rejectExtraParts);
	parser.on('filesLimit', rejectExtraParts);

	parser.on('field', (name, text, info) => {
		try {
			if (name !== 'manifest' || plan || info.valueTruncated)
				throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
			let input: unknown;
			try {
				input = JSON.parse(text);
			} catch {
				throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
			}
			const parsed = FolderUploadManifestSchema.safeParse(input);
			if (!parsed.success) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
			const manifest = (plan = planFolder(parsed.data));
			enqueue(async () => {
				progress?.update({
					state: 'transferring',
					method: 'http',
					label: manifest.roots.length === 1 ? manifest.roots[0] : posix.basename(root) || '/',
					paths: manifest.roots.map((name) => posix.join(root, name)),
					totalBytes: manifest.totalBytes,
					totalItems: manifest.rootDirectories.length + manifest.directories.length + manifest.files.length,
				});
				const { conflicts } = await folderConflicts(sftp, root, manifest, active);
				const allowed = new Set(manifest.files.filter(({ overwrite }) => overwrite).map(({ path }) => path));
				if (conflicts.some((path) => !allowed.has(path)))
					throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
				await mkdir(temporary);
				stageCreated = true;
				await mkdir(staged);
				for (const path of [...manifest.rootDirectories, ...manifest.directories]) {
					active.throwIfAborted();
					await mkdir(posix.join(staged, path));
					progress?.update({ completedItems: ++completedItems });
				}
			});
		} catch (cause) {
			controller.abort(cause);
		}
	});

	parser.on('file', (name, file) => {
		// The parser may reject a part while the preceding write still owns the SFTP channel.
		file.on('error', () => {});
		const entry = plan?.files[written++];
		if (name !== 'file' || !entry) {
			controller.abort(new WorkspaceError('WORKSPACE_INVALID_REQUEST'));
			return;
		}
		enqueue(async () => {
			progress?.update({ currentFile: entry.path });
			await writeSftpFile(sftp, posix.join(staged, entry.path), file, {
				signal: active,
				size: entry.size,

				progress: (confirmed) => progress?.update({ bytes: bytes + confirmed }),
			});
			bytes += entry.size;
			progress?.update({ completedItems: ++completedItems });
		});
	});

	try {
		await pipeline(source, parser, { signal: active }).catch(() => {
			controller.abort(new WorkspaceError('WORKSPACE_INVALID_REQUEST'));
		});
		await work;
		active.throwIfAborted();
		if (!plan || written !== plan.files.length) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST');
		progress?.update({ state: 'committing' });
		const restore: (() => Promise<void>)[] = [];
		const publishedTrees = new Set<string>();
		const rmdir = promisify(sftp.rmdir.bind(sftp));
		const cleanupSignal = new AbortController().signal;

		async function publish(path: string) {
			const target = posix.join(root, path);
			const source = posix.join(staged, path);
			active.throwIfAborted();
			await publishSftpRename(sftp, source, target);
			restore.push(async () => {
				await verifyParent(sftp, target, cleanupSignal);
				await rename(target, source);
			});
		}

		try {
			for (const path of plan.rootDirectories) {
				const target = posix.join(root, path);
				await verifyParent(sftp, target, active);
				const existing = await optionalStat(sftp, target);
				if (existing && !existing.isDirectory()) throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
				if (!existing) {
					await publish(path);
					publishedTrees.add(path);
				}
			}
			for (const path of plan.directories) {
				if (publishedTrees.has(path.split('/', 1)[0])) continue;
				const target = posix.join(root, path);
				await verifyParent(sftp, target, active);
				const existing = await optionalStat(sftp, target);
				if (existing && !existing.isDirectory()) throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
				if (!existing) {
					active.throwIfAborted();
					await mkdir(target);
					restore.push(async () => {
						await verifyParent(sftp, target, cleanupSignal);
						await rmdir(target);
					});
				}
			}
			for (const [index, { path, overwrite }] of plan.files.entries()) {
				if (publishedTrees.has(path.split('/', 1)[0])) continue;
				const target = posix.join(root, path);
				await verifyParent(sftp, target, active);
				const prior = await optionalStat(sftp, target);
				if (prior) {
					if (!overwrite || !prior.isFile()) throw new WorkspaceError('WORKSPACE_FILE_EXISTS', 409);
					const backup = posix.join(temporary, 'previous-' + index);
					active.throwIfAborted();
					await publishSftpRename(sftp, target, backup);
					restore.push(async () => {
						await verifyParent(sftp, target, cleanupSignal);
						await rename(backup, target);
					});
				}
				await publish(path);
			}
			active.throwIfAborted();
		} catch (cause) {
			if (cause instanceof WorkspaceError && cause.code === 'WORKSPACE_TRANSFER_UNKNOWN') {
				// Either version may be in the stage. Leave the destination and stage available for inspection.
				preserveStage = true;
				throw cause;
			}
			for (const undo of restore.reverse()) {
				try {
					await undo();
				} catch {
					preserveStage = true;
				}
			}
			if (preserveStage) throw new WorkspaceError('WORKSPACE_TRANSFER_ROLLBACK_FAILED', 409);
			throw cause;
		}
	} finally {
		if (stageCreated && !preserveStage && !isSftpClosed(sftp)) {
			try {
				await verifyParent(sftp, temporary, new AbortController().signal);
				await removeWorkspaceTree(sftp, temporary);
			} catch {
				throw new WorkspaceError('WORKSPACE_TRANSFER_ROLLBACK_FAILED', 409);
			}
		}
	}
}
