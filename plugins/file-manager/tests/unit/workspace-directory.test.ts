import { EventEmitter } from 'node:events';
import type { SshConnectionApi } from '@nexus-terminal/ssh/ssh-api';
import type { FileEntryWithStats, SFTPWrapper } from 'ssh2';
import { expect, it, vi } from 'vitest';
import { WorkspaceFiles } from '../../src/node/workspace-files';
import { visitSftpDirectory } from '../../src/node/workspace-sftp-directory';

type ReadReply = (error: Error | undefined, entries?: FileEntryWithStats[]) => void;

const eof = Object.assign(new Error('End of directory'), { code: 1 });

function entry(filename: string): FileEntryWithStats {
	return {
		filename,
		longname: filename,
		attrs: {
			mode: 0o100644,
			size: 10,
			mtime: 4,

			isDirectory: () => false,

			isSymbolicLink: () => false,

			isFile: () => true,
		} as FileEntryWithStats['attrs'],
	};
}

function files(
	realpath: SFTPWrapper['realpath'],
	readdir: (handle: Buffer, reply: ReadReply) => void,
	close = vi.fn((handle: Buffer, reply: (error?: Error) => void) => reply()),
) {
	const opendir = vi.fn((path: string, reply: (error: undefined, handle: Buffer) => void) =>
		reply(undefined, Buffer.from(path)),
	);
	const sftp = Object.assign(new EventEmitter(), { opendir, realpath, readdir, close, readable: true });
	const browser = new WorkspaceFiles({ sftp: async () => sftp as unknown as SFTPWrapper } as SshConnectionApi);
	return { browser, opendir, close, sftp };
}

it('starts reading absolute directories while the canonical path is still being resolved', async () => {
	const readStarted = Promise.withResolvers<string>();
	const resolvePath = Promise.withResolvers<string>();
	const { browser } = files(
		(_path, reply) => void resolvePath.promise.then((path) => reply(undefined, path)),
		(handle, reply) => {
			readStarted.resolve(handle.toString());
			reply(eof);
		},
	);

	const result = browser.list('/alias');
	try {
		await expect(readStarted.promise).resolves.toBe('/alias');
	} finally {
		resolvePath.resolve('/directory');
	}
	await expect(result).resolves.toEqual({ path: '/directory', entries: [] });
});

it('closes a failed alias read and uses the canonical directory', async () => {
	const readdir = vi.fn((handle: Buffer, reply: ReadReply) => {
		if (handle.toString() === '/alias') reply(new Error('Direct read unavailable'));
		else reply(eof);
	});
	const { browser, opendir, close } = files((_path, reply) => reply(undefined, '/directory'), readdir);

	await expect(browser.list('/alias')).resolves.toEqual({ path: '/directory', entries: [] });
	expect(opendir.mock.calls.map(([path]) => path)).toEqual(['/alias', '/directory']);
	expect(close.mock.calls.map(([handle]) => handle.toString())).toEqual(['/alias', '/directory']);
});

function pagedDirectory() {
	const replies: ReadReply[] = [];
	let requests = 0;
	const read = vi.fn((_handle: Buffer, reply: ReadReply) => {
		if (requests++ < 2)
			reply(
				undefined,
				Array.from({ length: 128 }, (_, index) => entry(String((requests - 1) * 128 + index))),
			);
		else replies.push(reply);
	});
	return {
		...files((path, reply) => reply(undefined, path), read),
		read,
		replies,
	};
}

it('visits prefetched responses in issue order and retains pages already issued when EOF arrives', async () => {
	const { browser, read, close, replies } = pagedDirectory();
	const result = browser.list('/directory');
	await vi.waitFor(() => expect(replies).toHaveLength(4));
	replies[1](eof);
	replies[2](undefined, [entry('258')]);
	replies[0](undefined, [entry('256')]);
	replies[3](eof);
	const { entries } = await result;
	expect(entries.map(({ name }) => name)).toEqual([
		...Array.from({ length: 257 }, (_, index) => String(index)),
		'258',
	]);
	expect(read).toHaveBeenCalledTimes(6);
	expect(close).toHaveBeenCalledOnce();
});

it('propagates I/O errors from a request that was already in flight at EOF', async () => {
	const { browser, close, replies } = pagedDirectory();
	const result = browser.list('/directory');
	const failed = expect(result).rejects.toThrow('Read lost');
	await vi.waitFor(() => expect(replies).toHaveLength(4));
	replies[0](eof);
	replies[2](new Error('Read lost'));
	replies[1](eof);
	replies[3](eof);
	await failed;
	expect(close).toHaveBeenCalledOnce();
});

it('stops refilling on cancel and waits for issued reads before closing the handle', async () => {
	const { browser, read, close, replies } = pagedDirectory();
	const controller = new AbortController();
	const result = browser.list('/directory', controller.signal);
	const canceled = expect(result).rejects.toMatchObject({ name: 'AbortError' });
	await vi.waitFor(() => expect(replies).toHaveLength(4));
	controller.abort();
	replies[0](undefined, [entry('256')]);
	await Promise.resolve();
	expect(close).not.toHaveBeenCalled();
	for (const reply of replies.slice(1)) reply(eof);
	await canceled;
	expect(read).toHaveBeenCalledTimes(6);
	expect(close).toHaveBeenCalledOnce();
});

it('finishes a canceled directory request when the SSH connection closes during a read', async () => {
	const controller = new AbortController();
	const reading = Promise.withResolvers<ReadReply>();
	const closeSent = Promise.withResolvers<never>();
	const { browser, close, sftp } = files(
		(path, reply) => reply(undefined, path),
		(_handle, reply) => reading.resolve(reply),
		vi.fn(() => closeSent.reject(new Error('SFTP drops commands sent after the channel ends'))),
	);
	const result = browser.list('/directory', controller.signal);
	const canceled = expect(Promise.race([result, closeSent.promise])).rejects.toMatchObject({ name: 'AbortError' });
	const reply = await reading.promise;
	controller.abort();
	// ssh2 fails the requests already sent, then marks the channel unreadable.
	reply(new Error('No response from server'));
	sftp.readable = false;
	await canceled;
	expect(close).not.toHaveBeenCalled();
});

it('closes after an early match and reads a fresh listing on the next request', async () => {
	let pages = 0;
	let item = 'first.txt';
	const read = vi.fn((_handle: Buffer, reply: ReadReply) => {
		if (pages++) {
			reply(eof);
			return;
		}
		reply(undefined, [entry(item), entry('../outside'), entry('nested/file'), entry('bad\0name')]);
	});
	const { browser, close, sftp } = files((path, reply) => reply(undefined, path), read);
	await visitSftpDirectory(sftp as unknown as SFTPWrapper, '/directory', (entries) =>
		entries.some(({ filename }) => filename === 'first.txt'),
	);
	expect(read).toHaveBeenCalledOnce();
	expect(close).toHaveBeenCalledOnce();

	pages = 0;
	item = 'new.txt';
	const listing = await browser.list('/directory');
	expect(listing.entries.map(({ path }) => path)).toEqual(['/directory/new.txt']);
	expect(read).toHaveBeenCalledTimes(3);
	expect(close).toHaveBeenCalledTimes(2);
});

it('checks only selected destination names before accepting a transfer', async () => {
	const read = vi.fn();
	const { browser, opendir, sftp } = files((path, reply) => reply(undefined, path), read);
	const directory = {
		...entry('target').attrs,

		isDirectory: () => true,
	};
	const lstat = vi.fn<SFTPWrapper['lstat']>((path, reply) => {
		if (path === '/target/folder') reply(undefined, directory);
		else if (path === '/target/report') reply(undefined, entry('report').attrs);
		else reply(Object.assign(new Error('Missing'), { code: 2 }), entry('missing').attrs);
	});
	Object.assign(sftp, {
		stat: (_path: string, reply: Function) => reply(undefined, directory),

		lstat,
	});

	const signal = new AbortController().signal;
	await expect(
		browser.hasDestinationConflict('/target', ['/old/folder', '/old/missing'], { signal, mergeDirectories: true }),
	).resolves.toBe(false);
	await expect(browser.hasDestinationConflict('/target', ['/old/folder'], { signal })).resolves.toBe(true);
	await expect(browser.hasDestinationConflict('/target', ['/old/report', '/old/report'], { signal })).resolves.toBe(
		true,
	);
	expect(lstat.mock.calls.map(([path]) => path)).toEqual([
		'/target/folder',
		'/target/missing',
		'/target/folder',
		'/target/report',
	]);
	expect(opendir).not.toHaveBeenCalled();
	expect(read).not.toHaveBeenCalled();
});

it('deduplicates permission targets and updates files before their parent', async () => {
	const { browser, sftp } = files(
		(path, reply) => reply(undefined, path === '/shortcut' ? '/folder/file' : path),
		vi.fn(),
	);
	const chmod = vi.fn<SFTPWrapper['chmod']>((_path, _mode, reply) => reply(undefined));
	Object.assign(sftp, { chmod });

	await browser.chmod(
		['/folder', '/shortcut', '/folder/file', '/folder/another'],
		0o600,
		new AbortController().signal,
	);
	expect(chmod.mock.calls.map(([path, mode]) => [path, mode])).toEqual([
		['/folder/file', 0o600],
		['/folder/another', 0o600],
		['/folder', 0o600],
	]);
});

it.each([
	{ count: 1000, truncated: false },
	{ count: 100000, truncated: true },
])('stops a wide search at the first extra match ($count entries)', async ({ count, truncated }) => {
	let next = 0;
	const read = vi.fn((_handle: Buffer, reply: ReadReply) => {
		if (next === count) {
			reply(eof);
			return;
		}
		const entries = Array.from({ length: Math.min(128, count - next) }, () => entry('match-' + next++));
		reply(undefined, entries);
	});
	const { browser, close } = files((path, reply) => reply(undefined, path), read);
	const result = await browser.search('/directory', 'match', new AbortController().signal);
	expect(result.truncated).toBe(truncated);
	expect(result.entries).toHaveLength(1000);
	expect(result.entries.at(-1)?.relativePath).toBe('match-999');
	expect(read.mock.calls.length).toBeLessThanOrEqual(11);
	expect(close).toHaveBeenCalledOnce();
});
