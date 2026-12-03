import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Uint8ArrayReader, ZipReader } from '@zip.js/zip.js';
import { expect, it } from 'vitest';
import WebSocket from 'ws';
import { z } from 'zod';
import { pluginFixture, setEnabled, startHost, until } from '../../test/tests/host';
import {
	FileSessionListSchema,
	OpenFileSessionResultSchema,
} from '../../file-manager/src/shared/file-session-types.js';
import { SessionCreateResultSchema } from '../src/shared/workspace-types.js';
import { ArchiveDownloadTicketSchema } from '../../file-manager/src/shared/workspace-transfer-http-types';
import { treeForm } from '../../file-manager/src/browser/files/transfer-tree';
import { startWorkspaceSsh } from './fixtures/workspace-ssh';

const id = '@nexus-terminal/file-manager';

const resource = (name: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);

it('uses an SFTP-only server and releases file sessions on every attachment exit', async () => {
	await using resources = new AsyncDisposableStack();
	const host = await startHost(
		resources,
		'@nexus-terminal/workspace',
		['ssh', 'credentials', 'connections', 'remote-tools', 'file-manager', 'workspace'].map((name) =>
			pluginFixture(new URL('../../' + name + '/', import.meta.url), '@nexus-terminal/' + name),
		),
	);
	const directory = await mkdtemp(join(tmpdir(), 'nexus-file-session-'));
	resources.defer(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, 'existing.txt'), 'existing file');
	await mkdir(join(directory, 'destination'));
	await mkdir(join(directory, 'source'));
	await writeFile(join(directory, 'source', 'nested.txt'), 'nested file');
	await symlink('existing.txt', join(directory, 'file-link.txt'));
	await symlink('source', join(directory, 'folder-link'));
	await symlink('gone.txt', join(directory, 'missing-link'));
	const ssh = await startWorkspaceSsh(resources, directory, { sftpOnly: true });
	const credential = z
		.object({ id: z.uuid() })
		.parse(
			await host.json(
				resource('credentials') + '/credentials',
				{ credential: { name: 'SFTP', username: 'fixture', password: 'fixture-only', type: 'password' } },
				'POST',
				201,
			),
		);
	const connection = z.object({ id: z.uuid() }).parse(
		await host.json(
			resource('connections') + '/connections',
			{
				connection: {
					name: 'SFTP Only',
					host: 'sdk-repository.test',
					port: ssh.port,
					type: 'ssh',
					credentialId: credential.id,
					tags: [],
				},
			},
			'POST',
			201,
		),
	);
	const login = await fetch(host.origin + '/api/auth/login', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ username: 'owner', password: 'sdk-fixture-password' }),
		signal: AbortSignal.timeout(5000),
	});
	expect(login.ok).toBe(true);
	const cookie = login.headers.get('set-cookie')?.split(';', 1)[0];
	await login.body?.cancel();
	if (!cookie) throw new Error('Missing test WebSocket authentication cookie');
	const base = resource('file-manager');
	const sessions = base + '/sessions';
	expect(await host.json(base + '/preferences')).toEqual({ confirmDeletion: true });
	expect(await host.json(base + '/preferences', { confirmDeletion: false }, 'PUT')).toEqual({
		confirmDeletion: false,
	});
	const favorites = base + '/favorites';
	const favorite = z
		.object({ items: z.array(z.object({ id: z.uuid(), version: z.number() })) })
		.parse(await host.json(favorites, { name: 'Saved source', path: '/source' })).items[0];
	expect(await host.json(favorites + '/' + favorite.id + '/use', undefined, 'POST')).toMatchObject({
		items: [{ id: favorite.id, lastUsedAt: expect.any(Number) }],
	});
	expect(
		await host.json(favorites + '/' + favorite.id + '?version=' + favorite.version, undefined, 'DELETE'),
	).toEqual({
		items: [],
	});

	const list = async () => FileSessionListSchema.parse(await host.json(sessions)).items;

	const createSession = async (hostKeyFingerprint?: string) =>
		OpenFileSessionResultSchema.parse(
			await host.json(sessions, { connectionId: connection.id, hostKeyFingerprint }),
		).result;

	async function createFiles(hostKeyFingerprint?: string) {
		const result = await createSession(hostKeyFingerprint);
		if (result.state !== 'opened') throw new Error('Expected the trusted file session to be created');
		expect(result.session.connectionId).toBe(connection.id);
		return result.session.id;
	}

	function openSocket(path: string, sessionId: string) {
		const url = new URL((path === '/file-session' ? base : resource('workspace')) + path, host.origin);
		url.protocol = 'ws:';
		url.searchParams.set('sessionId', sessionId);
		const socket = new WebSocket(url, { headers: { cookie }, handshakeTimeout: 5000 });
		resources.defer(() => socket.terminate());
		return socket;
	}

	async function attach(sessionId: string) {
		const socket = openSocket('/file-session', sessionId);
		await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
		await until(async () => (await list()).find((item) => item.id === sessionId));
		return socket;
	}

	async function assertRetired(sessionId: string) {
		await until(async () =>
			ssh.peers.size === 0 && !(await list()).some((item) => item.id === sessionId) ? true : undefined,
		);
	}

	async function assertSocketRejected(path: string, sessionId: string) {
		const socket = openSocket(path, sessionId);
		const [code] = await once(socket, 'close', { signal: AbortSignal.timeout(5000) });
		expect(code).toBe(1008);
	}

	expect(await createSession()).toMatchObject({ state: 'confirm-host', fingerprint: ssh.fingerprint });
	const first = await createFiles(ssh.fingerprint);
	const path = sessions + '/' + first;
	expect(await host.json(path + '/directory?path=%2F')).toMatchObject({
		entries: expect.arrayContaining([expect.objectContaining({ name: 'existing.txt' })]),
	});
	const firstSocket = await attach(first);
	await assertSocketRejected('/file-session', first);
	await assertSocketRejected('/terminal', first);
	await assertSocketRejected('/status', first);
	expect(firstSocket.readyState).toBe(WebSocket.OPEN);
	const terminalDirectory = await host.request(resource('workspace') + '/sessions/' + first + '/terminal-directory');
	expect(terminalDirectory.status).toBe(404);
	await terminalDirectory.body?.cancel();
	const downloaded = await host.request(path + '/file?path=%2Fexisting.txt');
	expect(downloaded.status).toBe(200);
	await expect(downloaded.text()).resolves.toBe('existing file');

	const resolve = (remote: string) => path + '/files/resolve?' + new URLSearchParams({ path: remote });

	expect(await host.json(resolve('/file-link.txt'))).toMatchObject({ path: '/existing.txt', kind: 'file' });
	expect(await host.json(resolve('/folder-link'))).toMatchObject({ path: '/source', kind: 'directory' });
	expect(await host.json(resolve('/missing-link'), undefined, 'GET', 404)).toMatchObject({
		code: 'WORKSPACE_FILE_NOT_FOUND',
	});
	const throughLink = await host.request(path + '/file?path=%2Ffile-link.txt');
	await expect(throughLink.text()).resolves.toBe('existing file');
	await host.json(
		path + '/files/transfer',
		{ sourceSessionId: first, paths: ['/file-link.txt', '/folder-link'], destination: '/destination' },
		'POST',
		202,
	);
	await until(async () => {
		try {
			return (await readFile(join(directory, 'destination', 'folder-link', 'nested.txt'), 'utf8')) ===
				'nested file'
				? true
				: undefined;
		} catch {
			return undefined;
		}
	});
	expect((await lstat(join(directory, 'destination', 'file-link.txt'))).isFile()).toBe(true);
	expect((await lstat(join(directory, 'destination', 'folder-link'))).isDirectory()).toBe(true);

	async function mutate(endpoint: string, data: unknown) {
		const response = await host.request(path + endpoint, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(data),
		});
		expect(response.status).toBe(204);
	}

	await mutate('/files/permissions', { paths: ['/file-link.txt'], mode: 0o640 });
	expect((await stat(join(directory, 'existing.txt'))).mode & 0o777).toBe(0o640);
	await host.json(
		path + '/files/permissions',
		{ paths: ['/file-link.txt', '/missing-link'], mode: 0o600 },
		'POST',
		404,
	);
	expect((await stat(join(directory, 'existing.txt'))).mode & 0o777).toBe(0o640);
	await mutate('/files', {
		mutation: { operation: 'rename', path: '/file-link.txt', destination: '/renamed-link.txt' },
	});
	expect((await lstat(join(directory, 'renamed-link.txt'))).isSymbolicLink()).toBe(true);
	await mutate('/files/remove', { paths: ['/renamed-link.txt', '/missing-link'] });
	await expect(lstat(join(directory, 'renamed-link.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
	await expect(lstat(join(directory, 'missing-link'))).rejects.toMatchObject({ code: 'ENOENT' });
	await expect(readFile(join(directory, 'existing.txt'), 'utf8')).resolves.toBe('existing file');
	const uploaded = await host.request(path + '/file?path=%2Fuploaded.txt&size=6', {
		method: 'PUT',
		headers: { 'content-type': 'application/octet-stream' },
		body: 'upload',
	});
	expect(uploaded.status).toBe(204);
	expect(await readFile(join(directory, 'uploaded.txt'), 'utf8')).toBe('upload');

	const folder = treeForm([
		{ path: 'browser-folder' },
		{ path: 'browser-folder/empty' },
		{ path: 'browser-folder/nested.txt', file: new File(['tree contents'], 'nested.txt') },
	]);
	const tree = await host.request(path + '/files/upload-tree?directory=%2F', { method: 'POST', body: folder });
	expect(tree.status, await tree.text()).toBe(204);
	const archiveRoute = path + '/files/download-archive';
	const prepared = ArchiveDownloadTicketSchema.parse(
		await host.json(archiveRoute, { paths: ['/browser-folder', '/existing.txt'] }, 'POST', 201),
	);
	const archiveUrl = archiveRoute + '/' + prepared.ticket;
	const header = await host.request(archiveUrl, { method: 'HEAD' });
	expect(header.status).toBe(200);
	expect(header.headers.get('content-type')).toBe('application/zip');
	const archived = await host.request(archiveUrl);
	expect(archived.status).toBe(200);
	expect(archived.headers.get('content-type')).toBe('application/zip');
	const zip = new ZipReader(new Uint8ArrayReader(new Uint8Array(await archived.arrayBuffer())));
	try {
		expect((await zip.getEntries()).map((entry) => entry.filename).sort()).toEqual([
			'browser-folder/',
			'browser-folder/empty/',
			'browser-folder/nested.txt',
			'existing.txt',
		]);
	} finally {
		await zip.close();
	}
	await host.json(archiveUrl, undefined, 'GET', 404);
	expect(ssh.terminalRequests).toEqual({ pty: 0, shell: 0, exec: 0 });
	const firstClosed = once(firstSocket, 'close', { signal: AbortSignal.timeout(5000) });
	const released = await host.request(path, { method: 'DELETE' });
	expect(released.status).toBe(204);
	await firstClosed;
	await assertRetired(first);

	const terminal = await host.request(resource('workspace') + '/sessions', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ connectionId: connection.id }),
	});
	expect(terminal.status).toBe(502);
	await terminal.body?.cancel();
	await until(async () => (ssh.peers.size === 0 ? true : undefined));
	expect(await list()).toEqual([]);

	const graceful = await createFiles();
	const gracefulSocket = await attach(graceful);
	gracefulSocket.close(1000);
	await assertRetired(graceful);
	const disconnected = await createFiles();
	const disconnectedSocket = await attach(disconnected);
	disconnectedSocket.terminate();
	await assertRetired(disconnected);

	const sshLost = await createFiles();
	const sshLostSocket = await attach(sshLost);
	const sshLostClosed = once(sshLostSocket, 'close', { signal: AbortSignal.timeout(5000) });
	for (const peer of ssh.peers) peer.end();
	await sshLostClosed;
	await assertRetired(sshLost);

	const unattached = await createFiles();
	await assertRetired(unattached);
	await assertSocketRejected('/file-session', unattached);

	const normal = await startWorkspaceSsh(resources, directory);
	const dual = z.object({ id: z.uuid() }).parse(
		await host.json(
			resource('connections') + '/connections',
			{
				connection: {
					name: 'Terminal and files',
					host: 'sdk-repository.test',
					port: normal.port,
					type: 'ssh',
					credentialId: credential.id,
				},
			},
			'POST',
			201,
		),
	);
	const terminalResult = SessionCreateResultSchema.parse(
		await host.json(resource('workspace') + '/sessions', {
			connectionId: dual.id,
			hostKeyFingerprint: normal.fingerprint,
		}),
	).result;
	if (terminalResult.state !== 'created') throw new Error('Expected the terminal session');
	const dualTerminal = openSocket('/terminal', terminalResult.session.id);
	await once(dualTerminal, 'open', { signal: AbortSignal.timeout(5000) });
	const dualFiles = OpenFileSessionResultSchema.parse(await host.json(sessions, { connectionId: dual.id })).result;
	if (dualFiles.state !== 'opened') throw new Error('Expected the files session to reuse terminal host trust');
	await attach(dualFiles.session.id);
	expect(normal.peers.size).toBe(2);
	expect(normal.terminalRequests).toMatchObject({ pty: 1, shell: 1 });
	const stopped = await host.request(sessions + '/' + dualFiles.session.id, { method: 'DELETE' });
	expect(stopped.status).toBe(204);
	await until(async () => (normal.peers.size === 1 ? true : undefined));
	expect(dualTerminal.readyState).toBe(WebSocket.OPEN);
	const outputFrame = once(dualTerminal, 'message', { signal: AbortSignal.timeout(5000) });
	normal.channels.at(-1)!.write('terminal still connected');
	const [output, isBinary] = await outputFrame;
	expect(isBinary).toBe(true);
	expect(output.toString()).toBe('terminal still connected');
	await host.request(resource('workspace') + '/sessions/' + terminalResult.session.id, { method: 'DELETE' });

	const disabled = await createFiles();
	const disabledSocket = await attach(disabled);
	const disabledClosed = once(disabledSocket, 'close', { signal: AbortSignal.timeout(10000) });
	await setEnabled(host, id, false);
	await disabledClosed;
	await until(async () => (ssh.peers.size === 0 ? true : undefined));
	expect(ssh.channels).toEqual([]);
	expect(ssh.terminalRequests).toEqual({ pty: 1, shell: 0, exec: 0 });
}, 90_000);
