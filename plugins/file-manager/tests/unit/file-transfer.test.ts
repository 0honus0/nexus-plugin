import { afterEach, expect, it, vi } from 'vitest';
import { lstat, mkdtemp, mkdir, writeFile, readFile, rm, symlink, readlink, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localSftp } from '../../../remote-tools/tests/fixtures/local-sftp';
import { removeWorkspaceTree, transferWorkspaceFiles } from '../../src/node/workspace-file-transfer';
const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'workspace-copy-'));
	roots.push(root);
	await mkdir(join(root, 'source'));
	await mkdir(join(root, 'target'));
	return root;
}

const options = () => ({ signal: new AbortController().signal, move: false, overwrite: false });

it('copies a tree, hidden files and links and retains the source', async () => {
	const root = await fixture(),
		source = join(root, 'source'),
		target = join(root, 'target');
	await writeFile(join(source, '.hidden'), 'hello');
	await symlink('.hidden', join(source, 'link'));
	await symlink('missing', join(source, 'dangling'));
	await transferWorkspaceFiles(localSftp(), localSftp(), [source], target, options());
	expect(await readFile(join(target, 'source/.hidden'), 'utf8')).toBe('hello');
	expect(await readlink(join(target, 'source/link'))).toBe('.hidden');
	expect(await readlink(join(target, 'source/dangling'))).toBe('missing');
	expect(await readFile(join(source, '.hidden'), 'utf8')).toBe('hello');
	expect(await readdir(target)).toEqual(['source']);
});

it('follows an individually copied link and fails if its target is missing', async () => {
	const root = await fixture();
	const source = join(root, 'source');
	const target = join(root, 'target');
	const link = join(source, 'link');
	const missing = join(source, 'dangling');
	await writeFile(join(source, 'original'), 'linked file');
	await symlink('original', link);
	await symlink('missing', missing);
	await transferWorkspaceFiles(localSftp(), localSftp(), [link], target, options());
	expect((await lstat(join(target, 'link'))).isFile()).toBe(true);
	expect(await readFile(join(target, 'link'), 'utf8')).toBe('linked file');
	expect(await readlink(link)).toBe('original');
	await expect(transferWorkspaceFiles(localSftp(), localSftp(), [missing], target, options())).rejects.toMatchObject({
		code: 2,
	});
	expect(await readdir(target)).toEqual(['link']);
});

it('requires overwrite and keeps existing directory permissions while merging', async () => {
	const root = await fixture(),
		source = join(root, 'source'),
		target = join(root, 'target');
	await writeFile(join(source, 'file'), 'new');
	await mkdir(join(target, 'source'), { mode: 0o750 });
	await writeFile(join(target, 'source/file'), 'old');
	await expect(transferWorkspaceFiles(localSftp(), localSftp(), [source], target, options())).rejects.toMatchObject({
		code: 'WORKSPACE_FILE_EXISTS',
	});
	expect(await readFile(join(target, 'source/file'), 'utf8')).toBe('old');
	await transferWorkspaceFiles(localSftp(), localSftp(), [source], target, {
		...options(),
		overwrite: true,
	});
	expect(await readFile(join(target, 'source/file'), 'utf8')).toBe('new');
	expect((await stat(join(target, 'source'))).mode & 0o777).toBe(0o750);
});

it('requires a remote check when the second publication fails after the first was written', async () => {
	const root = await fixture();
	const source = join(root, 'source');
	const target = join(root, 'target');
	const names = ['first', 'second'];
	await Promise.all(names.map((name) => writeFile(join(source, name), name)));
	const destination = localSftp();
	const rename = destination.rename.bind(destination);
	let published = false;
	destination.rename = (from, to, callback) => {
		if (published) return callback!(Object.assign(new Error('Permission denied'), { code: 3 }));
		published = true;
		rename(from, to, callback!);
	};

	await expect(
		transferWorkspaceFiles(
			localSftp(),
			destination,
			names.map((name) => join(source, name)),
			target,
			options(),
		),
	).rejects.toMatchObject({ code: 'WORKSPACE_TRANSFER_UNKNOWN' });
	const finished = await readdir(target);
	expect(finished).toHaveLength(1);
	expect(await readFile(join(target, finished[0]), 'utf8')).toBe(finished[0]);
	expect((await readdir(source)).sort()).toEqual(names);
});

it('preserves the previous destination when its backup rename reply is lost', async () => {
	const root = await fixture();
	const source = join(root, 'source/file');
	const target = join(root, 'target');
	await writeFile(source, 'new');
	await writeFile(join(target, 'file'), 'original');
	const destination = localSftp();
	const rename = destination.rename.bind(destination);
	destination.rename = (from, to, callback) =>
		rename(from, to, (cause) =>
			callback!(cause ?? Object.assign(new Error('Lost response'), { code: 'ECONNRESET' })),
		);

	await expect(
		transferWorkspaceFiles(localSftp(), destination, [source], target, { ...options(), overwrite: true }),
	).rejects.toMatchObject({ code: 'WORKSPACE_TRANSFER_UNKNOWN' });
	const [stage] = await readdir(target);
	expect(stage).toMatch(/^\.nexus-copy-/u);
	const backup = (await readdir(join(target, stage))).find((name) => name.startsWith('.replace-'));
	expect(await readFile(join(target, stage, backup!), 'utf8')).toBe('original');
	expect(await readFile(source, 'utf8')).toBe('new');
});

it('cuts only after copying and rejects a same-server descendant target', async () => {
	const root = await fixture(),
		source = join(root, 'source'),
		target = join(root, 'target');
	await writeFile(join(source, 'file'), 'move');
	await expect(
		transferWorkspaceFiles(localSftp(), localSftp(), [source], source, {
			...options(),
			sameServer: true,
		}),
	).rejects.toMatchObject({ code: 'WORKSPACE_TRANSFER_SAME_PATH' });
	await transferWorkspaceFiles(localSftp(), localSftp(), [source], target, {
		...options(),
		move: true,
	});
	await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
	expect(await readFile(join(target, 'source/file'), 'utf8')).toBe('move');
});

it('renames a directory and a link in the same SFTP session without copying their contents', async () => {
	const root = await fixture();
	const source = join(root, 'source');
	const target = join(root, 'target');
	const link = join(root, 'link');
	await writeFile(join(source, 'file'), 'unchanged');
	await symlink('missing', link);
	const original = await stat(join(source, 'file'));
	const sftp = localSftp();
	const read = vi.spyOn(sftp, 'readdir');
	const open = vi.spyOn(sftp, 'open');
	const rename = vi.spyOn(sftp, 'rename');

	await transferWorkspaceFiles(sftp, sftp, [source, link], target, { ...options(), move: true });

	expect(read).not.toHaveBeenCalled();
	expect(open).not.toHaveBeenCalled();
	expect(rename.mock.calls.map(([from, to]) => [from, to])).toEqual([
		[source, join(target, 'source')],
		[link, join(target, 'link')],
	]);
	expect((await stat(join(target, 'source/file'))).ino).toBe(original.ino);
	expect(await readlink(join(target, 'link'))).toBe('missing');
	expect(await readdir(root)).toEqual(['target']);
});

it('waits for both metadata reads before reporting a failed move', async () => {
	const root = await fixture();
	const source = join(root, 'source/missing');
	const target = join(root, 'target');
	const sftp = localSftp();
	const inspect = sftp.lstat.bind(sftp);
	const missingReported = Promise.withResolvers<void>();
	const inspectingTarget = Promise.withResolvers<void>();
	const releaseTarget = Promise.withResolvers<void>();
	sftp.lstat = (path, callback) => {
		if (path === source)
			return inspect(path, (cause, attrs) => {
				callback!(cause, attrs);
				missingReported.resolve();
			});
		if (path !== join(target, 'missing')) return inspect(path, callback);
		inspectingTarget.resolve();
		void releaseTarget.promise.then(() => inspect(path, callback));
	};

	let settled = false;
	const outcome = transferWorkspaceFiles(sftp, sftp, [source], target, { ...options(), move: true }).catch(
		(cause: unknown) => {
			settled = true;
			return cause;
		},
	);
	try {
		await Promise.all([inspectingTarget.promise, missingReported.promise]);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(settled).toBe(false);
	} finally {
		releaseTarget.resolve();
		await expect(outcome).resolves.toMatchObject({ code: 2 });
	}
});

it('restores a partial rename before falling back after a confirmed cross-filesystem refusal', async () => {
	const root = await fixture();
	const first = join(root, 'source/first');
	const second = join(root, 'source/second');
	const target = join(root, 'target');
	await writeFile(first, 'one');
	await writeFile(second, 'two');
	const sftp = localSftp();
	const rename = sftp.rename.bind(sftp);
	sftp.rename = vi.fn((from, to, callback) => {
		if (from === second && to === join(target, 'second')) {
			callback!(Object.assign(new Error('Rename crosses filesystem'), { code: 4 }));
		} else rename(from, to, callback!);
	});

	await transferWorkspaceFiles(sftp, sftp, [first, second], target, { ...options(), move: true });

	expect(
		vi
			.mocked(sftp.rename)
			.mock.calls.slice(0, 3)
			.map(([from, to]) => [from, to]),
	).toEqual([
		[first, join(target, 'first')],
		[second, join(target, 'second')],
		[join(target, 'first'), first],
	]);
	expect(await readdir(join(root, 'source'))).toEqual([]);
	expect(await readFile(join(target, 'first'), 'utf8')).toBe('one');
	expect(await readFile(join(target, 'second'), 'utf8')).toBe('two');
});

it('does not copy or retry after losing the response to an issued rename', async () => {
	const root = await fixture();
	const source = join(root, 'source/file');
	const target = join(root, 'target');
	await writeFile(source, 'moved');
	const sftp = localSftp();
	const rename = sftp.rename.bind(sftp);
	sftp.rename = (from, to, callback) =>
		rename(from, to, (cause) =>
			callback!(cause ?? Object.assign(new Error('Lost response'), { code: 'ECONNRESET' })),
		);
	const read = vi.spyOn(sftp, 'open');

	await expect(
		transferWorkspaceFiles(sftp, sftp, [source], target, { ...options(), move: true }),
	).rejects.toMatchObject({
		code: 'WORKSPACE_TRANSFER_UNKNOWN',
	});
	expect(read).not.toHaveBeenCalled();
	expect(await readFile(join(target, 'file'), 'utf8')).toBe('moved');
});

it('rejects moving the source onto itself through a directory alias', async () => {
	const root = await fixture();
	const source = join(root, 'source');
	const alias = join(root, 'alias');
	await symlink(source, alias);
	await writeFile(join(source, 'file'), 'original');
	const sftp = localSftp();

	await expect(
		transferWorkspaceFiles(sftp, sftp, [join(alias, 'file')], source, {
			...options(),
			move: true,
			overwrite: true,
		}),
	).rejects.toMatchObject({ code: 'WORKSPACE_TRANSFER_SAME_PATH' });
	expect(await readFile(join(source, 'file'), 'utf8')).toBe('original');
});

it('deletes listed files without restatting each one and unlinks a selected link in place', async () => {
	const root = await fixture();
	const source = join(root, 'source');
	const outside = join(root, 'target', 'retained');
	await writeFile(outside, 'keep');
	await symlink(outside, join(source, 'link'));
	await Promise.all(Array.from({ length: 12 }, (_, index) => writeFile(join(source, `${index}.txt`), 'remove')));
	const sftp = localSftp();
	const stat = vi.spyOn(sftp, 'lstat');
	await removeWorkspaceTree(sftp, source, new AbortController().signal);
	expect(stat.mock.calls.map(([path]) => path)).toEqual([source]);
	expect(await readdir(root)).toEqual(['target']);
	expect(await readFile(outside, 'utf8')).toBe('keep');
});
it('rejects destination symlink ancestors without writing through them', async () => {
	const root = await fixture(),
		source = join(root, 'source'),
		target = join(root, 'target');
	await writeFile(join(source, 'file'), 'new');
	await mkdir(join(root, 'outside'));
	await symlink(join(root, 'outside'), join(target, 'source'));
	await expect(
		transferWorkspaceFiles(localSftp(), localSftp(), [source], target, {
			...options(),
			overwrite: true,
		}),
	).rejects.toMatchObject({ code: 'WORKSPACE_FILE_EXISTS' });
	expect(await readdir(join(root, 'outside'))).toEqual([]);
});
it('retains the original when publication fails and restores the overwrite backup', async () => {
	const root = await fixture(),
		source = join(root, 'source/file'),
		target = join(root, 'target');
	await writeFile(source, 'new');
	await writeFile(join(target, 'file'), 'old');
	const destination = localSftp(),
		rename = destination.rename.bind(destination);
	destination.rename = (from, to, callback) => {
		if (from.includes('/.nexus-copy-') && !from.includes('/.replace-') && to === join(target, 'file'))
			callback!(Object.assign(Error('fixture'), { code: 4 }));
		else rename(from, to, callback!);
	};
	await expect(
		transferWorkspaceFiles(localSftp(), destination, [source], target, {
			...options(),
			overwrite: true,
		}),
	).rejects.toMatchObject({ code: 4 });
	expect(await readFile(join(target, 'file'), 'utf8')).toBe('old');
	expect(await readFile(source, 'utf8')).toBe('new');
	expect(await readdir(target)).toEqual(['file']);
});

it('uses native staging when available and reports its real transport', async () => {
	const { cp } = await import('node:fs/promises');
	const root = await fixture(),
		source = join(root, 'source'),
		target = join(root, 'target');
	await writeFile(join(source, 'file'), 'native');
	const updates: unknown[] = [];
	await transferWorkspaceFiles(localSftp(), localSftp(), [source], target, {
		...options(),
		progress: {
			signal: options().signal,

			update: (patch) => updates.push(patch),
		},

		async native(stage, paths) {
			for (const path of paths)
				await cp(path, join(stage, path.split('/').pop()!), { recursive: true, preserveTimestamps: true });
			return { state: 'copied', method: 'rsync' };
		},
	});
	expect(await readFile(join(target, 'source/file'), 'utf8')).toBe('native');
	expect(updates).toContainEqual(expect.objectContaining({ method: 'rsync' }));
});

it('relays only an explicit pre-dispatch unavailable result and preserves unknown native staging', async () => {
	const root = await fixture(),
		source = join(root, 'source/file'),
		target = join(root, 'target');
	await writeFile(source, 'relay');
	await transferWorkspaceFiles(localSftp(), localSftp(), [source], target, {
		...options(),

		native: async () => ({ state: 'unavailable', reason: 'unreachable' }),
	});
	expect(await readFile(join(target, 'file'), 'utf8')).toBe('relay');
	await expect(
		transferWorkspaceFiles(localSftp(), localSftp(), [source], target, {
			...options(),
			overwrite: true,

			native: async () => {
				throw Object.assign(Error('unconfirmed'), { code: 'REMOTE_TOOLS_TRANSFER_UNKNOWN' });
			},
		}),
	).rejects.toMatchObject({ code: 'REMOTE_TOOLS_TRANSFER_UNKNOWN' });
	expect((await readdir(target)).some((path) => path.startsWith('.nexus-copy-'))).toBe(true);
	expect(await readFile(join(target, 'file'), 'utf8')).toBe('relay');
});

it('rejects traversal paths before opening a staging area', async () => {
	const root = await fixture();
	for (const path of [join(root, 'source') + '/..', join(root, 'source') + '/.', 'relative']) {
		await expect(
			transferWorkspaceFiles(localSftp(), localSftp(), [path], join(root, 'target'), options()),
		).rejects.toMatchObject({ code: 'WORKSPACE_INVALID_REQUEST' });
	}
	expect(await readdir(join(root, 'target'))).toEqual([]);
});
