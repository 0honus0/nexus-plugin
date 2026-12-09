import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { promisify } from 'node:util';
import ssh2 from 'ssh2';
import { expect, it, vi } from 'vitest';
import { treeForm, treeManifest } from '../../src/browser/files/transfer-tree';
import { FolderUploadManifestSchema } from '../../src/shared/workspace-transfer-http-types';
import { WorkspaceArchiveDownloads, writeWorkspaceArchive } from '../../src/node/workspace-download-archive';
import { preflightFolderUpload, uploadWorkspaceFolder } from '../../src/node/workspace-folder-upload';
import { startWorkspaceSsh } from '../../../workspace/tests/fixtures/workspace-ssh';

const sftpTimeout = 20_000;

async function sftpFixture(resources: AsyncDisposableStack, beforeRead?: (path: string) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), 'nexus-tree-sftp-'));
	resources.defer(() => rm(root, { recursive: true, force: true }));
	const remote = await startWorkspaceSsh(resources, root, { sftpOnly: true, beforeRead });
	const client = new ssh2.Client();
	resources.defer(() => {
		client.end();
	});
	const ready = once(client, 'ready');
	client.connect({
		host: '127.0.0.1',
		port: remote.port,
		username: 'fixture',
		password: 'fixture-only',
		sock: await connectedSocket(remote.port),
	});
	await ready;
	const sftp = await promisify(client.sftp.bind(client))();
	await mkdir(join(root, 'destination'));
	return { sftp, root, destination: join(root, 'destination'), remote };
}

async function connectedSocket(port: number) {
	const socket = createConnection({ host: '127.0.0.1', port });
	socket.setNoDelay(true);
	await once(socket, 'connect');
	return socket;
}

function formRequest(form: FormData) {
	return new Request('http://localhost/upload', { method: 'POST', body: form });
}

async function upload(sftp: ssh2.SFTPWrapper, form: FormData, signal = new AbortController().signal) {
	const request = formRequest(form);
	const source = Readable.from(request.body!);
	await uploadWorkspaceFolder(sftp, '/destination', source, request.headers.get('content-type')!, signal);
}

it(
	'uploads folder trees and ordinary files together over the SFTP subsystem',
	async () => {
		await using resources = new AsyncDisposableStack();
		const { root, sftp, destination, remote } = await sftpFixture(resources);
		const renames: string[] = [];
		const rename = sftp.rename.bind(sftp);
		sftp.rename = (from, to, callback) => {
			renames.push(to);
			rename(from, to, callback);
		};
		await upload(
			sftp,
			treeForm([
				{ path: '项目 folder' },
				{ path: '项目 folder/empty' },
				{ path: '项目 folder/level-two' },
				{ path: '项目 folder/level-two/日本語.bin', file: new File([Uint8Array.of(0, 255)], '日本語.bin') },
				{ path: 'loose.txt', file: new File(['ordinary'], 'loose.txt') },
			]),
		);
		expect(await readdir(destination)).toEqual(['loose.txt', '项目 folder']);
		expect(await readdir(join(destination, '项目 folder/empty'))).toEqual([]);
		expect(await readFile(join(destination, '项目 folder/level-two/日本語.bin'))).toEqual(Buffer.from([0, 255]));
		expect(await readFile(join(destination, 'loose.txt'), 'utf8')).toBe('ordinary');
		expect(await readdir(root)).toEqual(['destination']);
		expect(renames).toEqual(['/destination/项目 folder', '/destination/loose.txt']);
		expect(remote.terminalRequests).toEqual({ pty: 0, exec: 0, shell: 0 });
	},
	sftpTimeout,
);

it(
	'rolls back an overwrite and a newly published tree when canceled during commit',
	async () => {
		await using resources = new AsyncDisposableStack();
		const { sftp, destination } = await sftpFixture(resources);
		await mkdir(join(destination, 'existing'));
		await writeFile(join(destination, 'existing/replace.txt'), 'keep original');
		await writeFile(join(destination, 'existing/unselected.txt'), 'keep unselected');
		const abort = new AbortController();
		const rename = sftp.rename.bind(sftp);
		sftp.rename = (from, to, callback) => {
			rename(from, to, (cause) => {
				if (!cause && to === '/destination/existing/replace.txt') abort.abort();
				callback?.(cause);
			});
		};
		await expect(
			upload(
				sftp,
				treeForm(
					[
						{ path: 'fresh' },
						{ path: 'fresh/empty' },
						{ path: 'existing' },
						{ path: 'existing/empty' },
						{ path: 'existing/replace.txt', file: new File(['replacement'], 'replace.txt') },
					],
					new Set(['existing/replace.txt']),
				),
				abort.signal,
			),
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(await readdir(destination)).toEqual(['existing']);
		expect(await readdir(join(destination, 'existing'))).toEqual(['replace.txt', 'unselected.txt']);
		expect(await readFile(join(destination, 'existing/replace.txt'), 'utf8')).toBe('keep original');
		expect(await readFile(join(destination, 'existing/unselected.txt'), 'utf8')).toBe('keep unselected');
	},
	sftpTimeout,
);

it(
	'cancels archive streaming during remote reads and keeps the SFTP session usable',
	async () => {
		await using resources = new AsyncDisposableStack();
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { root, sftp } = await sftpFixture(resources, (path) => {
			if (path !== '/blocked.txt') return Promise.resolve();
			reading.resolve();
			return release.promise;
		});
		await writeFile(join(root, 'blocked.txt'), Buffer.alloc(128 * 1024, 0x31));
		const archives = new WorkspaceArchiveDownloads();
		const abort = new AbortController();
		const { ticket } = await archives.prepare(sftp, 'fixture', ['/blocked.txt'], abort.signal);
		const output = new PassThrough().resume();
		const writing = writeWorkspaceArchive(sftp, archives.get('fixture', ticket, true), output, abort.signal);
		const canceled = expect(writing).rejects.toBeDefined();
		try {
			await reading.promise;
			abort.abort();
		} finally {
			release.resolve();
		}
		await canceled;
		output.destroy();
		expect((await promisify(sftp.stat.bind(sftp))('/destination')).isDirectory()).toBe(true);
	},
	sftpTimeout,
);

it(
	'keeps both versions when a folder overwrite loses the acknowledgement for moving the original',
	async () => {
		await using resources = new AsyncDisposableStack();
		const { sftp, destination } = await sftpFixture(resources);
		await mkdir(join(destination, 'tree'));
		await writeFile(join(destination, 'tree/file.txt'), 'original');
		const rename = sftp.rename.bind(sftp);
		sftp.rename = (from, to, callback) => {
			rename(from, to, (cause) => {
				const lost = !cause && from === '/destination/tree/file.txt';
				callback?.(lost ? Object.assign(new Error('Lost SFTP reply'), { code: 'ECONNRESET' }) : cause);
			});
		};
		const form = treeForm(
			[{ path: 'tree' }, { path: 'tree/file.txt', file: new File(['replacement'], 'file.txt') }],
			new Set(['tree/file.txt']),
		);
		const outcome = await upload(sftp, form).catch((cause: unknown) => cause);
		const stage = (await readdir(destination)).find((name) => name.startsWith('.nexus-upload-'));
		expect(stage).toBeDefined();
		expect(await readFile(join(destination, stage!, 'previous-0'), 'utf8')).toBe('original');
		expect(await readFile(join(destination, stage!, 'data/tree/file.txt'), 'utf8')).toBe('replacement');
		expect(outcome).toMatchObject({ code: 'WORKSPACE_TRANSFER_UNKNOWN' });
	},
	sftpTimeout,
);

it(
	'rejects traversal, malformed trees and symlink conflicts before publishing anything',
	async () => {
		await using resources = new AsyncDisposableStack();
		const { root, sftp, destination } = await sftpFixture(resources);
		await mkdir(join(root, 'outside'));
		await symlink(join(root, 'outside'), join(destination, 'link'));
		for (const path of [
			'../outside',
			'/outside',
			'C:/outside',
			'link\\outside',
			'link/.. /outside',
			'missing/child',
		]) {
			await expect(upload(sftp, treeForm([{ path }]))).rejects.toMatchObject({
				code: 'WORKSPACE_INVALID_REQUEST',
			});
		}
		await expect(
			upload(sftp, treeForm([{ path: 'link' }, { path: 'link/new', file: new File(['data'], 'new') }])),
		).rejects.toMatchObject({ code: 'WORKSPACE_FILE_EXISTS' });
		const linkedDirectory = formRequest(treeForm([{ path: 'new' }]));
		await expect(
			uploadWorkspaceFolder(
				sftp,
				'/destination/link',
				Readable.from(linkedDirectory.body!),
				linkedDirectory.headers.get('content-type')!,
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'WORKSPACE_NOT_A_DIRECTORY' });
		expect(await readdir(destination)).toEqual(['link']);
		expect(await readdir(join(root, 'outside'))).toEqual([]);
	},
	sftpTimeout,
);

it(
	'merges a directory using per-file conflict choices while preserving untouched contents and modes',
	async () => {
		await using resources = new AsyncDisposableStack();
		const { sftp, destination } = await sftpFixture(resources);
		await mkdir(join(destination, 'tree'), { mode: 0o750 });
		for (const name of ['replace.txt', 'skip.txt', 'untouched.txt'])
			await writeFile(join(destination, 'tree', name), 'old ' + name);
		const directories = [{ path: 'tree' }, { path: 'tree/empty' }];
		const picked = ['replace.txt', 'skip.txt', 'new.txt'].map((name) => ({
			path: 'tree/' + name,
			file: new File(['new ' + name], name),
		}));
		const manifest = FolderUploadManifestSchema.parse(treeManifest([...directories, ...picked]));
		const resolveParent = vi.spyOn(sftp, 'realpath');
		await expect(
			preflightFolderUpload(sftp, '/destination', manifest, new AbortController().signal),
		).resolves.toEqual({
			conflicts: ['tree/replace.txt', 'tree/skip.txt'],
		});
		expect(resolveParent.mock.calls.filter(([path]) => path === '/destination/tree')).toHaveLength(1);
		resolveParent.mockRestore();
		await expect(upload(sftp, treeForm([...directories, ...picked]))).rejects.toMatchObject({
			code: 'WORKSPACE_FILE_EXISTS',
		});
		expect(await readFile(join(destination, 'tree/replace.txt'), 'utf8')).toBe('old replace.txt');
		await upload(sftp, treeForm([...directories, picked[0], picked[2]], new Set(['tree/replace.txt'])));
		expect(await readFile(join(destination, 'tree/replace.txt'), 'utf8')).toBe('new replace.txt');
		expect(await readFile(join(destination, 'tree/skip.txt'), 'utf8')).toBe('old skip.txt');
		expect(await readFile(join(destination, 'tree/untouched.txt'), 'utf8')).toBe('old untouched.txt');
		expect(await readFile(join(destination, 'tree/new.txt'), 'utf8')).toBe('new new.txt');
		expect(await readdir(join(destination, 'tree/empty'))).toEqual([]);
		expect(await readdir(destination)).toEqual(['tree']);
		expect((await promisify(sftp.stat.bind(sftp))('/destination/tree')).mode & 0o777).toBe(0o750);
	},
	sftpTimeout,
);

it(
	'cancels a partial body, validates sizes and removes each unpublished tree',
	async () => {
		await using resources = new AsyncDisposableStack();
		const { sftp, destination } = await sftpFixture(resources);
		const form = treeForm([{ path: 'tree' }, { path: 'tree/file', file: new File(['abcdefghi'], 'file') }]);
		const request = formRequest(form);
		const raw = Buffer.from(await request.arrayBuffer());
		const source = new PassThrough();
		const abort = new AbortController();
		const writing = uploadWorkspaceFolder(
			sftp,
			'/destination',
			source,
			request.headers.get('content-type')!,
			abort.signal,
		);
		const canceled = expect(writing).rejects.toMatchObject({ name: 'AbortError' });
		try {
			source.write(raw.subarray(0, raw.lastIndexOf('abcdefghi') + 3));
			await expect.poll(() => readdir(destination)).toEqual([expect.stringMatching(/^\.nexus-upload-/u)]);
		} finally {
			abort.abort();
		}
		await canceled;
		expect(await readdir(destination)).toEqual([]);

		form.set(
			'manifest',
			JSON.stringify({
				entries: [
					{ kind: 'directory', path: 'tree' },
					{ kind: 'file', path: 'tree/file', size: 3 },
				],
			}),
		);
		// The manifest is the first part, before any file stream.
		await expect(upload(sftp, form)).rejects.toMatchObject({ code: 'WORKSPACE_TRANSFER_SIZE_MISMATCH' });
		expect(await readdir(destination)).toEqual([]);
	},
	sftpTimeout,
);

it(
	'streams selected folders and regular files into a ZIP without following recursive links',
	async () => {
		await using resources = new AsyncDisposableStack();
		const { root, sftp, remote } = await sftpFixture(resources);
		await mkdir(join(root, 'folder space/空目录'), { recursive: true });
		await writeFile(join(root, 'folder space/文件.bin'), Uint8Array.of(1, 2, 255));
		await writeFile(join(root, 'outside.txt'), 'own selection');
		await symlink('../outside.txt', join(root, 'folder space/outside-link'));
		const archives = new WorkspaceArchiveDownloads();
		const signal = new AbortController().signal;
		const resolveParent = vi.spyOn(sftp, 'realpath');
		const { ticket, name } = await archives.prepare(
			sftp,
			'fixture',
			['/folder space', '/folder space/文件.bin', '/outside.txt'],
			signal,
		);
		expect(resolveParent.mock.calls.map(([path]) => path)).toEqual(['/']);
		resolveParent.mockRestore();
		expect(name).toBe('files.zip');
		expect(() => archives.get('other-session', ticket, true)).toThrow('WORKSPACE_TRANSFER_NOT_FOUND');
		const selection = archives.get('fixture', ticket, true);
		expect(() => archives.get('fixture', ticket, true)).toThrow('WORKSPACE_TRANSFER_NOT_FOUND');
		const output = new PassThrough();
		const [data] = await Promise.all([buffer(output), writeWorkspaceArchive(sftp, selection, output, signal)]);
		const reader = new ZipReader(new Uint8ArrayReader(data));
		try {
			const entries = await reader.getEntries();
			expect(entries.map((entry) => entry.filename).sort()).toEqual([
				'folder space/',
				'folder space/文件.bin',
				'folder space/空目录/',
				'outside.txt',
			]);
			const file = entries.find((entry) => entry.filename.endsWith('文件.bin'))!;
			if (file.directory) throw new Error('Expected a ZIP file entry');
			expect(await file.getData(new Uint8ArrayWriter())).toEqual(Uint8Array.of(1, 2, 255));
		} finally {
			await reader.close();
		}
		expect(remote.terminalRequests).toEqual({ pty: 0, exec: 0, shell: 0 });
	},
	sftpTimeout,
);
