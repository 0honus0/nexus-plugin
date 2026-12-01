import { posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { SFTPWrapper } from 'ssh2';
import type { SshConnectionApi } from '@nexus-terminal/ssh/ssh-api';
import type { RemoteArchiveApi } from './remote-tools-contract.js';
import { ArchiveInputSchema, ExtractInputSchema } from '../shared/remote-file-types.js';
import { NativeArchiveCommands } from './archive-commands.js';
import { NativeArchiveFailure } from './archive-command-error.js';
import type { NativeArchiveOperationOutcome } from './archive-command-types.js';
import { validateListing, resolveLinkTargets, resolveHardlinkTargets } from './archive-rules.js';
import type { RemoteCommandExecutor } from './remote-command.js';
import { RemoteToolsError } from './remote-tools-error.js';
import { openRemoteSftp } from './remote-sftp.js';

interface PublishedFile {
	kind: 'file';
	source: string;
	destination: string;
	backup?: string;
	installing: boolean;
}

interface PublishedDirectory {
	kind: 'directory';
	destination: string;
	mode: number;
	created: boolean;
	settingMode: boolean;
}

type Publication = PublishedFile | PublishedDirectory;

const publicationTails = new WeakMap<Pick<SshConnectionApi, 'sftp'>, Promise<void>>();

/** Native tools work on private snapshots/staging directories; SFTP publishes verified results.
 * An unconfirmed remote exit retains its private paths rather than deleting under a live writer.
 */
export class RemoteArchives implements RemoteArchiveApi {
	private readonly native: NativeArchiveCommands;
	private readonly pending = new Set<Promise<unknown>>();

	constructor(
		private readonly connection: Pick<SshConnectionApi, 'sftp'>,
		commands: Pick<RemoteCommandExecutor, 'script'>,
		private readonly lifetime: AbortSignal,
	) {
		this.native = new NativeArchiveCommands(commands);
	}

	async settled(): Promise<void> {
		await Promise.allSettled(this.pending);
	}

	#assertOpen(): void {
		if (this.lifetime.aborted) throw new RemoteToolsError('REMOTE_TOOLS_EXEC_DISPOSED');
	}

	#run<T>(
		signal: AbortSignal | undefined,
		action: (sftp: SFTPWrapper, signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		const task = this.#withSftp(signal, action);
		this.pending.add(task);
		return task.finally(() => this.pending.delete(task));
	}

	async #withSftp<T>(
		signal: AbortSignal | undefined,
		action: (sftp: SFTPWrapper, signal: AbortSignal) => Promise<T>,
	) {
		const combined = signal ? AbortSignal.any([signal, this.lifetime]) : this.lifetime;
		combined.throwIfAborted();
		const sftp = await openRemoteSftp(this.connection, combined);
		try {
			combined.throwIfAborted();
			return await action(sftp, combined);
		} catch (cause) {
			if (cause instanceof NativeArchiveFailure) {
				throw new RemoteToolsError(
					cause.reason === 'missing_tool'
						? 'REMOTE_TOOLS_ARCHIVE_TOOL_MISSING'
						: 'REMOTE_TOOLS_ARCHIVE_FAILED',
					{ cause },
				);
			}
			throw cause;
		} finally {
			sftp.end();
		}
	}

	#check(outcome: NativeArchiveOperationOutcome) {
		if (outcome.status === 'completed') return;
		throw new RemoteToolsError(
			outcome.reason === 'missing_tool'
				? 'REMOTE_TOOLS_ARCHIVE_TOOL_MISSING'
				: outcome.reason === 'password_required'
					? 'REMOTE_TOOLS_ARCHIVE_PASSWORD_REQUIRED'
					: outcome.reason === 'invalid_password'
						? 'REMOTE_TOOLS_ARCHIVE_PASSWORD_INVALID'
						: 'REMOTE_TOOLS_ARCHIVE_FAILED',
		);
	}

	#publish(action: () => Promise<void>) {
		// Bindings sharing an SSH connection must wait for any archive rollback before publishing.
		const task = (publicationTails.get(this.connection) ?? Promise.resolve()).then(action);
		publicationTails.set(
			this.connection,
			task.catch(() => {}),
		);
		return task;
	}

	readonly compress = async (...[input, options]: Parameters<RemoteArchiveApi['compress']>): Promise<void> => {
		this.#assertOpen();
		const value = ArchiveInputSchema.parse(input);
		await this.#run(options?.signal, async (sftp, signal) => {
			const native = this.native;
			const directory = await promisify(sftp.realpath.bind(sftp))(posix.dirname(value.destination));
			const destination = posix.join(directory, posix.basename(value.destination));
			if (!value.overwrite && (await lstat(sftp, destination)))
				throw new RemoteToolsError('REMOTE_TOOLS_FILE_EXISTS');
			const paths = value.paths;
			// Selection always belongs to one browser directory. No glob/pattern interpretation.
			const cwd = posix.dirname(paths[0]);
			if (paths.some((p) => posix.dirname(p) !== cwd || p === destination || destination.startsWith(p + '/')))
				throw new RemoteToolsError('REMOTE_TOOLS_ARCHIVE_UNSAFE');
			if (value.format !== 'zip' && value.password !== undefined)
				throw new RemoteToolsError('REMOTE_TOOLS_ARCHIVE_UNSAFE');
			await native.requireTools(
				value.format === 'zip' ? ['zip'] : ['tar', value.format === 'tar.gz' ? 'gzip' : 'bzip2'],
				() => 300000,
				signal,
			);
			const temporary = posix.join(directory, '.nexus-archive-' + randomUUID() + '.' + value.format);
			let confirmed = false;
			try {
				const result = await native.compress(
					cwd,
					paths,
					temporary,
					[posix.relative(cwd, temporary), posix.relative(cwd, destination)],
					value.format,
					() => 3600000,
					signal,
					() => {},
					value.password,
				);
				confirmed = result.writerExited;
				this.#check(result.outcome);
				if (!result.finished || !confirmed) throw new RemoteToolsError('REMOTE_TOOLS_EXEC_OUTCOME_UNKNOWN');
				await this.#publish(async () => {
					signal.throwIfAborted();
					await publishFile(sftp, temporary, destination, value.overwrite);
				});
			} finally {
				if (confirmed) await removeTree(sftp, temporary);
			}
		});
	};

	readonly extract = async (...[input, options]: Parameters<RemoteArchiveApi['extract']>): Promise<void> => {
		this.#assertOpen();
		const value = ExtractInputSchema.parse(input);
		await this.#run(options?.signal, async (sftp, signal) => {
			const native = this.native;
			const root = await promisify(sftp.realpath.bind(sftp))(value.destination);
			const suffix = randomUUID();
			const snapshot = posix.join(root, '.nexus-source-' + suffix + '.' + value.format);
			const stage = posix.join(root, '.nexus-extract-' + suffix);
			let confirmed = false;
			let failure: { cause: unknown } | undefined;
			let keepStage = false;
			try {
				await native.requireTools(
					value.format === 'zip'
						? ['cp', 'unzip', 'zipinfo', 'od']
						: ['cp', 'tar', 'od', value.format === 'tar.gz' ? 'gzip' : 'bzip2'],
					() => 300000,
					signal,
				);
				const copied = await native.copySnapshot(value.archive, snapshot, () => 3600000, signal);
				confirmed = true;
				this.#check(copied);
				const listing = await native.list(snapshot, value.format, () => 3600000, signal);
				const members = validateListing(listing.names, listing.modes, value.format, value.archive);
				if (members.size > 100000 || [...members.values()].reduce((n, m) => n + m.size, 0) > 16 * 1024 ** 3)
					throw new RemoteToolsError('REMOTE_TOOLS_ARCHIVE_UNSAFE');
				for (const member of members.values())
					if (member.kind === 'symlink' && value.format === 'zip')
						member.linkTarget = await native.readZipLinkTarget(
							snapshot,
							member.rawName,
							() => 300000,
							signal,
							value.password,
						);
				resolveLinkTargets(members);
				const hardlinks = resolveHardlinkTargets(members);
				// Validate every output ancestor before a single user-visible write.
				for (const [name, member] of members) {
					const parts = name.split('/');
					for (let i = 1; i < parts.length; i++) {
						const found = await lstat(sftp, posix.join(root, ...parts.slice(0, i)));
						if (found && !found.isDirectory()) throw new RemoteToolsError('REMOTE_TOOLS_FILE_EXISTS');
					}
					const found = await lstat(sftp, posix.join(root, name));
					if (
						found &&
						!(found.isDirectory() && member.kind === 'directory') &&
						(!value.overwrite || found.isDirectory() || member.kind === 'directory')
					)
						throw new RemoteToolsError('REMOTE_TOOLS_FILE_EXISTS');
				}
				confirmed = false;
				const result = await native.extract(
					{
						snapshot,
						stage,
						format: value.format,
						excludedMembers: [
							'./',
							...[...members.values()]
								.filter((m) => m.kind === 'symlink' || m.hardlink)
								.map((m) => m.rawName),
						],
						hasContent: [...members.values()].some((m) => m.kind !== 'symlink' && !m.hardlink),
					},
					() => 3600000,
					signal,
					() => {},
					value.password,
				);
				confirmed = true;
				this.#check(result.outcome);
				if (!result.done) throw new RemoteToolsError('REMOTE_TOOLS_EXEC_OUTCOME_UNKNOWN');
				const directories = new Set<string>();
				const directoryModes = new Map<string, number>();
				for (const [name, member] of members) {
					const parts = name.split('/');
					for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'));
					if (member.kind === 'directory') directories.add(name);
				}
				for (const name of [...directories].sort((a, b) => a.split('/').length - b.split('/').length)) {
					const source = posix.join(stage, name);
					const attrs = await lstat(sftp, source);
					if (attrs && !attrs.isDirectory()) throw new RemoteToolsError('REMOTE_TOOLS_ARCHIVE_UNSAFE');
					if (!attrs) await promisify(sftp.mkdir.bind(sftp))(source);
					directoryModes.set(source, (attrs?.mode ?? 0o755) & 0o1777);
					await promisify(sftp.chmod.bind(sftp))(source, (attrs?.mode ?? 0o755) | 0o700);
				}
				for (const [name, member] of members) {
					signal.throwIfAborted();
					if (member.kind === 'symlink')
						await promisify(sftp.symlink.bind(sftp))(member.linkTarget!, posix.join(stage, name));
					else if (member.hardlink)
						this.#check(
							await native.createHardlink(stage, hardlinks.get(name)!.target, name, () => 300000, signal),
						);
					const attrs = await lstat(sftp, posix.join(stage, name));
					if (
						!attrs ||
						attrs.mode & 0o6000 ||
						(member.kind === 'file' &&
							(!attrs.isFile() || attrs.size !== (hardlinks.get(name)?.size ?? member.size)))
					)
						throw new RemoteToolsError('REMOTE_TOOLS_ARCHIVE_UNSAFE');
				}
				await this.#publish(async () => {
					signal.throwIfAborted();
					const publication: Publication[] = [];
					try {
						await publishTree(sftp, stage, root, value.overwrite, signal, directoryModes, publication);
						for (const entry of publication.toReversed()) {
							if (entry.kind !== 'directory') continue;
							signal.throwIfAborted();
							entry.settingMode = true;
							await promisify(sftp.chmod.bind(sftp))(entry.destination, entry.mode);
						}
						// Keep the previous files until the last cancelable step has completed.
						signal.throwIfAborted();
					} catch (cause) {
						const errors = await restorePublication(sftp, publication);
						if (!errors.length) throw cause;
						keepStage = true;
						throw new RemoteToolsError('REMOTE_TOOLS_EXEC_OUTCOME_UNKNOWN', {
							cause: new AggregateError([cause, ...errors], 'Could not restore archive extraction'),
						});
					}
					const backups = publication.flatMap((entry) =>
						entry.kind === 'file' && entry.backup ? [entry.backup] : [],
					);
					const errors = await cleanExtractArtifacts(backups, promisify(sftp.unlink.bind(sftp)));
					if (errors.length)
						throw new RemoteToolsError('REMOTE_TOOLS_EXEC_OUTCOME_UNKNOWN', {
							cause: new AggregateError(errors, 'Could not remove archive extraction backups'),
						});
				});
			} catch (cause) {
				failure = { cause };
			}
			if (confirmed) {
				const errors = await cleanExtractArtifacts(keepStage ? [snapshot] : [stage, snapshot], (path) =>
					removeTree(sftp, path),
				);
				if (errors.length > 0)
					throw new RemoteToolsError('REMOTE_TOOLS_EXEC_OUTCOME_UNKNOWN', {
						cause: new AggregateError(
							failure ? [failure.cause, ...errors] : errors,
							'Could not clean up archive extraction',
						),
					});
			}
			if (failure) throw failure.cause;
		});
	};
}

async function lstat(sftp: SFTPWrapper, path: string) {
	try {
		return await promisify(sftp.lstat.bind(sftp))(path);
	} catch (cause) {
		if ((cause as { code?: number }).code === 2) return undefined;
		throw cause;
	}
}

async function removeTree(sftp: SFTPWrapper, path: string): Promise<void> {
	const attrs = await lstat(sftp, path);
	if (!attrs) return;
	if (attrs.isDirectory()) {
		for (const e of await promisify(sftp.readdir.bind(sftp))(path))
			if (e.filename !== '.' && e.filename !== '..') await removeTree(sftp, posix.join(path, e.filename));
		await promisify(sftp.rmdir.bind(sftp))(path);
	} else await promisify(sftp.unlink.bind(sftp))(path);
}

async function publishFile(sftp: SFTPWrapper, from: string, to: string, overwrite: boolean) {
	const previous = await lstat(sftp, to);
	if (previous && (!overwrite || previous.isDirectory())) throw new RemoteToolsError('REMOTE_TOOLS_FILE_EXISTS');
	const backup = to + '.nexus-replace-' + randomUUID();
	if (previous) await promisify(sftp.rename.bind(sftp))(to, backup);
	try {
		await promisify(sftp.rename.bind(sftp))(from, to);
	} catch (cause) {
		if (previous) await promisify(sftp.rename.bind(sftp))(backup, to);
		throw cause;
	}
	if (previous) await promisify(sftp.unlink.bind(sftp))(backup);
}

async function publishTree(
	sftp: SFTPWrapper,
	from: string,
	to: string,
	overwrite: boolean,
	signal: AbortSignal,
	directoryModes: ReadonlyMap<string, number>,
	publication: Publication[],
): Promise<void> {
	for (const entry of await promisify(sftp.readdir.bind(sftp))(from)) {
		if (entry.filename === '.' || entry.filename === '..') continue;
		signal.throwIfAborted();
		const source = posix.join(from, entry.filename),
			destination = posix.join(to, entry.filename);
		if (entry.attrs.isDirectory()) {
			const found = await lstat(sftp, destination);
			if (found && !found.isDirectory()) throw new RemoteToolsError('REMOTE_TOOLS_FILE_EXISTS');
			if (!found) {
				const directory: PublishedDirectory = {
					kind: 'directory',
					destination,
					mode: directoryModes.get(source) ?? entry.attrs.mode & 0o1777,
					created: false,
					settingMode: false,
				};
				publication.push(directory);
				await promisify(sftp.mkdir.bind(sftp))(destination);
				directory.created = true;
			}
			await publishTree(sftp, source, destination, overwrite, signal, directoryModes, publication);
		} else {
			const previous = await lstat(sftp, destination);
			if (previous && (!overwrite || previous.isDirectory()))
				throw new RemoteToolsError('REMOTE_TOOLS_FILE_EXISTS');
			const backup = previous ? posix.join(to, '.nexus-replace-' + randomUUID()) : undefined;
			const file: PublishedFile = { kind: 'file', source, destination, backup, installing: false };
			publication.push(file);
			const rename = promisify(sftp.rename.bind(sftp));
			if (backup) await rename(destination, backup);
			file.installing = true;
			await rename(source, destination);
		}
	}
}

async function restoreFile(sftp: SFTPWrapper, { source, destination, backup, installing }: PublishedFile) {
	const rename = promisify(sftp.rename.bind(sftp));
	let current = await lstat(sftp, destination);
	if (backup && !(await lstat(sftp, backup))) {
		// A failed backup rename can leave the original in place.
		if (!installing && current) return;
		throw new Error(`Archive backup is missing at ${backup}`);
	}
	if (installing && !(await lstat(sftp, source))) {
		if (!current || current.isDirectory())
			throw new Error(`Archive install could not be located at ${destination}`);
		await rename(destination, source);
		current = undefined;
	}
	if (backup) {
		if (current) throw new Error(`Archive backup at ${backup} could not be restored to occupied ${destination}`);
		await rename(backup, destination);
	}
}

async function restorePublication(sftp: SFTPWrapper, publication: Publication[]) {
	const errors: unknown[] = [];
	const chmod = promisify(sftp.chmod.bind(sftp));
	for (const entry of publication) {
		if (entry.kind !== 'directory' || !entry.settingMode) continue;
		try {
			const attrs = await lstat(sftp, entry.destination);
			if (attrs?.isDirectory()) await chmod(entry.destination, 0o700);
		} catch (cause) {
			errors.push(new Error(`Could not reopen archive directory ${entry.destination}`, { cause }));
		}
	}
	const rmdir = promisify(sftp.rmdir.bind(sftp));
	for (const entry of publication.reverse()) {
		try {
			if (entry.kind === 'file') await restoreFile(sftp, entry);
			else if (entry.created) {
				if (await lstat(sftp, entry.destination)) await rmdir(entry.destination);
			} else if (await lstat(sftp, entry.destination)) {
				// The mkdir request failed. A path we cannot identify must be kept.
				throw new Error('Archive directory creation could not be confirmed');
			}
		} catch (cause) {
			errors.push(new Error(`Could not restore archive path ${entry.destination}`, { cause }));
		}
	}
	return errors;
}

async function cleanExtractArtifacts(paths: string[], remove: (path: string) => Promise<void>) {
	const errors: unknown[] = [];
	for (const path of paths) {
		try {
			await remove(path);
		} catch (cause) {
			errors.push(new Error(`Could not remove archive artifact ${path}`, { cause }));
		}
	}
	return errors;
}
