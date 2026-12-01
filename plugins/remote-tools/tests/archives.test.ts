import { afterEach, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, mkdir, writeFile, readFile, rm, symlink, lstat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { SshConnectionApi } from '@nexus-terminal/ssh/ssh-api';
import type { SFTPWrapper } from 'ssh2';
import { localSftp } from './fixtures/local-sftp';
import { RemoteArchives } from '../src/node/remote-archives';
import type { RemoteCommandExecutor } from '../src/node/remote-command';
import { RemoteToolsSession } from '../src/node/remote-tools-session.js';
const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'remote-archives-'));
	roots.push(root);
	const sftp = localSftp();
	const connection = { sftp: async () => sftp } as unknown as SshConnectionApi;
	const commands: Pick<RemoteCommandExecutor, 'script'> = {
		script: async (command) => {
			try {
				const result = await promisify(execFile)('sh', ['-c', command], {
					maxBuffer: 16 * 1024 * 1024,
				});
				return { ...result, code: 0 };
			} catch (cause) {
				const e = cause as { code: number; stdout: string; stderr: string };
				return { code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
			}
		},
	};
	const archives = new RemoteArchives(connection, commands, new AbortController().signal);
	return { root, archives, sftp, connection, commands };
}

async function overwriteFixture() {
	const fixtureState = await fixture();
	const { root } = fixtureState;
	const source = join(root, 'source');
	const destination = join(root, 'output');
	const archive = join(root, 'overwrite.tar.gz');
	await mkdir(join(source, 'new/nested'), { recursive: true });
	await mkdir(destination);
	await Promise.all([
		writeFile(join(source, 'a.txt'), 'new A'),
		writeFile(join(source, 'b.txt'), 'new B'),
		writeFile(join(source, 'new/nested/c.txt'), 'new C'),
		writeFile(join(source, 'z.txt'), 'new Z'),
		writeFile(join(destination, 'a.txt'), 'old A'),
		writeFile(join(destination, 'b.txt'), 'old B'),
		writeFile(join(destination, 'z.txt'), 'old Z'),
	]);
	await promisify(execFile)('tar', ['-czf', archive, '-C', source, 'a.txt', 'b.txt', 'new', 'z.txt']);
	return {
		...fixtureState,
		destination,
		input: { archive, destination, format: 'tar.gz' as const, overwrite: true },
	};
}

it.each(['cancel', 'failure'] as const)('restores overwritten files after publication %s', async (interruption) => {
	const { archives, destination, input, sftp } = await overwriteFixture();
	const signal = new AbortController();
	const rename = sftp.rename.bind(sftp);
	const failure = new Error('test publish failure');
	const trigger = vi.fn();
	vi.spyOn(sftp, 'rename').mockImplementation((from, to, callback) => {
		if (!from.includes('/.nexus-extract-') || to !== join(destination, 'z.txt')) {
			rename(from, to, callback);
			return;
		}
		trigger();
		if (interruption === 'failure') callback(failure);
		else
			rename(from, to, (cause) => {
				if (!cause) signal.abort();
				callback(cause);
			});
	});
	const operation = archives.extract(input, { signal: signal.signal });
	if (interruption === 'cancel') await expect(operation).rejects.toMatchObject({ name: 'AbortError' });
	else await expect(operation).rejects.toBe(failure);
	expect(trigger).toHaveBeenCalledOnce();
	expect(await readFile(join(destination, 'a.txt'), 'utf8')).toBe('old A');
	expect(await readFile(join(destination, 'b.txt'), 'utf8')).toBe('old B');
	expect(await readFile(join(destination, 'z.txt'), 'utf8')).toBe('old Z');
	expect(await readdir(destination)).toEqual(['a.txt', 'b.txt', 'z.txt']);
});

it('keeps both versions and restores other files if one extract rollback fails', async () => {
	const { archives, destination, input, sftp } = await overwriteFixture();
	const rename = sftp.rename.bind(sftp);
	const abort = new AbortController();
	const failed = vi.fn();
	vi.spyOn(sftp, 'rename').mockImplementation((from, to, callback) => {
		if (from.includes('/.nexus-replace-') && to === join(destination, 'b.txt')) {
			failed();
			callback(new Error('test restore failure'));
			return;
		}
		rename(from, to, (cause) => {
			if (!cause && from.includes('/.nexus-extract-') && to === join(destination, 'z.txt')) abort.abort();
			callback(cause);
		});
	});
	await expect(archives.extract(input, { signal: abort.signal })).rejects.toMatchObject({
		code: 'REMOTE_TOOLS_EXEC_OUTCOME_UNKNOWN',
	});
	expect(failed).toHaveBeenCalledOnce();
	expect(await readFile(join(destination, 'a.txt'), 'utf8')).toBe('old A');
	expect(await readFile(join(destination, 'z.txt'), 'utf8')).toBe('old Z');
	const entries = await readdir(destination);
	const backup = entries.find((name) => name.startsWith('.nexus-replace-'))!;
	const stage = entries.find((name) => name.startsWith('.nexus-extract-'))!;
	expect(entries).toEqual([stage, backup, 'a.txt', 'z.txt']);
	expect(await readFile(join(destination, backup), 'utf8')).toBe('old B');
	expect(await readFile(join(destination, stage, 'b.txt'), 'utf8')).toBe('new B');
});

it('keeps the committed extraction when cancellation arrives during backup cleanup', async () => {
	const { archives, destination, input, sftp } = await overwriteFixture();
	const abort = new AbortController();
	const unlink = sftp.unlink.bind(sftp);
	vi.spyOn(sftp, 'unlink').mockImplementation((path, callback) => {
		if (path.includes('/.nexus-replace-')) abort.abort();
		unlink(path, callback);
	});
	await archives.extract(input, { signal: abort.signal });
	expect(abort.signal.aborted).toBe(true);
	expect(await readdir(destination)).toEqual(['a.txt', 'b.txt', 'new', 'z.txt']);
	expect(await readFile(join(destination, 'a.txt'), 'utf8')).toBe('new A');
	expect(await readFile(join(destination, 'b.txt'), 'utf8')).toBe('new B');
	expect(await readFile(join(destination, 'new/nested/c.txt'), 'utf8')).toBe('new C');
	expect(await readFile(join(destination, 'z.txt'), 'utf8')).toBe('new Z');
});

it('continues cleaning committed extract artifacts when one backup cannot be unlinked', async () => {
	const { archives, destination, input, sftp } = await overwriteFixture();
	const unlink = sftp.unlink.bind(sftp);
	let blocked: string | undefined;
	vi.spyOn(sftp, 'unlink').mockImplementation((path, callback) => {
		if (!blocked && path.includes('/.nexus-replace-')) {
			blocked = path;
			callback(new Error('test cleanup failure'));
			return;
		}
		unlink(path, callback);
	});
	await expect(archives.extract(input)).rejects.toMatchObject({ code: 'REMOTE_TOOLS_EXEC_OUTCOME_UNKNOWN' });
	expect(await readFile(blocked!, 'utf8')).toBe('old A');
	expect((await readdir(destination)).filter((name) => name.startsWith('.nexus-'))).toHaveLength(1);
	expect(await readFile(join(destination, 'a.txt'), 'utf8')).toBe('new A');
	expect(await readFile(join(destination, 'z.txt'), 'utf8')).toBe('new Z');
});

it('reopens newly created directories if cancellation follows their final permission change', async () => {
	const { root, archives, destination, input, sftp } = await overwriteFixture();
	const source = join(root, 'source');
	await chmod(join(source, 'new'), 0o500);
	try {
		await promisify(execFile)('tar', ['-czf', input.archive, '-C', source, 'a.txt', 'b.txt', 'new', 'z.txt']);
	} finally {
		await chmod(join(source, 'new'), 0o700);
	}
	const abort = new AbortController();
	const setMode = sftp.chmod.bind(sftp);
	const modeChanges: number[] = [];
	vi.spyOn(sftp, 'chmod').mockImplementation((path, mode, callback) => {
		setMode(path, mode, (cause) => {
			if (!cause && path === join(destination, 'new')) {
				modeChanges.push(Number(mode));
				if (mode === 0o500) abort.abort();
			}
			callback(cause);
		});
	});
	await expect(archives.extract(input, { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
	expect(modeChanges).toEqual([0o500, 0o700]);
	expect(await readdir(destination)).toEqual(['a.txt', 'b.txt', 'z.txt']);
	expect(await readFile(join(destination, 'a.txt'), 'utf8')).toBe('old A');
});

it('waits for rollback before another binding on the same connection publishes into the destination', async () => {
	const { root, archives, connection, commands, destination, input, sftp } = await overwriteFixture();
	const second = new RemoteArchives(connection, commands, new AbortController().signal);
	const secondArchive = join(root, 'second.tar.gz');
	await writeFile(join(root, 'source/a.txt'), 'second A');
	await promisify(execFile)('tar', ['-czf', secondArchive, '-C', join(root, 'source'), 'a.txt', 'z.txt']);
	const firstInstalled = Promise.withResolvers<string>();
	const finishFirstInstall = Promise.withResolvers<void>();
	const secondStaged = Promise.withResolvers<void>();
	const abort = new AbortController();
	const target = join(destination, 'a.txt');
	const rename = sftp.rename.bind(sftp);
	let firstStage: string | undefined;
	vi.spyOn(sftp, 'rename').mockImplementation((from, to, callback) => {
		if (firstStage || !from.includes('/.nexus-extract-') || to !== target) {
			rename(from, to, callback);
			return;
		}
		firstStage = dirname(from);
		rename(from, to, (cause) => {
			if (cause) {
				firstInstalled.reject(cause);
				callback(cause);
				return;
			}
			firstInstalled.resolve(firstStage!);
			void finishFirstInstall.promise.then(() => callback(null));
		});
	});
	const firstResult = expect(archives.extract(input, { signal: abort.signal })).rejects.toMatchObject({
		name: 'AbortError',
	});
	const firstStagePath = await firstInstalled.promise;
	const stat = sftp.lstat.bind(sftp);
	vi.spyOn(sftp, 'lstat').mockImplementation((path, callback) => {
		stat(path, (cause, attrs) => {
			callback(cause, attrs);
			if (path.includes('/.nexus-extract-') && dirname(path) !== firstStagePath && path.endsWith('/z.txt'))
				secondStaged.resolve();
		});
	});
	const readDirectory = vi.spyOn(sftp, 'readdir');
	const secondResult = second.extract({ ...input, archive: secondArchive });
	try {
		await secondStaged.promise;
		await setImmediate();
		expect(readDirectory).not.toHaveBeenCalled();
		expect(await readFile(target, 'utf8')).toBe('new A');
	} finally {
		abort.abort();
		finishFirstInstall.resolve();
		await Promise.all([firstResult, secondResult]);
	}
	expect(await readFile(target, 'utf8')).toBe('second A');
	expect(await readFile(join(destination, 'b.txt'), 'utf8')).toBe('old B');
	expect(await readdir(destination)).toEqual(['a.txt', 'b.txt', 'z.txt']);
});

it('a binding waits for an active archive to release its SFTP channel on close', async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const end = vi.fn();
	const exec = vi.fn();
	const sftp = {
		realpath(path: string, callback: (cause: null, path: string) => void) {
			entered.resolve();
			void release.promise.then(() => callback(null, path));
		},

		end,
	} as unknown as SFTPWrapper;
	const connection = {
		exec,

		sftp: async () => sftp,

		getState: () => ({ state: 'connected' }),

		onStateChange: () => vi.fn(),
	} as unknown as SshConnectionApi;
	const session = new RemoteToolsSession(connection, new AbortController().signal);
	const { compress } = session.archives;
	const operation = compress({
		paths: ['/source'],
		destination: '/output.tar.gz',
		format: 'tar.gz',
		overwrite: true,
	});
	const canceled = expect(operation).rejects.toMatchObject({ code: 'REMOTE_TOOLS_EXEC_CANCELED' });
	await entered.promise;
	const complete = vi.fn();
	const closing = session.close().then(complete);
	await Promise.resolve();
	expect(complete).not.toHaveBeenCalled();
	release.resolve();
	await canceled;
	await closing;
	expect(end).toHaveBeenCalledOnce();
	expect(exec).not.toHaveBeenCalled();
});

it.each(['tar.gz', 'tar.bz2', 'zip'] as const)(
	'round-trips %s with safe symlinks, collisions and hidden files',
	async (format) => {
		const { root, archives } = await fixture();
		await mkdir(join(root, 'source'));
		await writeFile(join(root, 'source', '.hidden'), 'secret');
		await writeFile(join(root, 'source', 'hello.txt'), 'hello');
		await symlink('hello.txt', join(root, 'source', 'link'));
		const destination = join(root, 'sample.' + format);
		await archives.compress({ paths: [join(root, 'source')], destination, format });
		await mkdir(join(root, 'output'));
		await archives.extract({ archive: destination, destination: join(root, 'output'), format });
		expect(await readFile(join(root, 'output/source/.hidden'), 'utf8')).toBe('secret');
		expect((await lstat(join(root, 'output/source/link'))).isSymbolicLink()).toBe(true);
		await expect(
			archives.extract({ archive: destination, destination: join(root, 'output'), format }),
		).rejects.toMatchObject({ code: 'REMOTE_TOOLS_FILE_EXISTS' });
		expect((await readdir(root)).filter((p) => p.startsWith('.nexus-'))).toEqual([]);
	},
	30000,
);
it('rejects escaping archive symlinks before publication', async () => {
	const { root, archives } = await fixture();
	await mkdir(join(root, 'source'));
	await symlink('../../outside', join(root, 'source', 'escape'));
	const archive = join(root, 'unsafe.tar.gz');
	await promisify(execFile)('tar', ['-czf', archive, '-C', root, 'source']);
	await mkdir(join(root, 'output'));
	await expect(
		archives.extract({ archive, destination: join(root, 'output'), format: 'tar.gz' }),
	).rejects.toMatchObject({ code: 'REMOTE_TOOLS_ARCHIVE_UNSAFE' });
	expect(await readdir(join(root, 'output'))).toEqual([]);
});
it('round-trips an encrypted ZIP and preserves the password error', async () => {
	const { root, archives } = await fixture();
	await writeFile(join(root, 'file.txt'), 'encrypted');
	const archive = join(root, 'encrypted.zip');
	await archives.compress({
		paths: [join(root, 'file.txt')],
		destination: archive,
		format: 'zip',
		password: 'fixture-only',
	});
	await mkdir(join(root, 'output'));
	await expect(
		archives.extract({
			archive,
			destination: join(root, 'output'),
			format: 'zip',
			password: 'wrong',
		}),
	).rejects.toMatchObject({ code: 'REMOTE_TOOLS_ARCHIVE_PASSWORD_INVALID' });
	await archives.extract({
		archive,
		destination: join(root, 'output'),
		format: 'zip',
		password: 'fixture-only',
	});
	expect(await readFile(join(root, 'output/file.txt'), 'utf8')).toBe('encrypted');
}, 30000);
