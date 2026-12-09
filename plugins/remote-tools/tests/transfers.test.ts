import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import type { SFTPWrapper } from 'ssh2';
import { Ssh } from '../../ssh/src/node/ssh-api.js';
import { RemoteTools } from '../src/node/remote-tools-api.js';
import type { RemoteToolsSessionApi } from '../src/node/remote-tools-contract.js';
import { testScope } from './fixtures/scope.js';
import { RemoteTransfer } from '../src/node/remote-transfer';
import type { RemoteTransferTarget } from '../src/shared/remote-transfer-types';

it('attempts every authentication file cleanup after a delete fails and preserves the native exit', async () => {
	const algorithm = 'ssh-ed25519';
	const hostKey = Buffer.alloc(4 + algorithm.length + 1);
	hostKey.writeUInt32BE(algorithm.length);
	hostKey.write(algorithm, 4);
	const fingerprint = 'SHA256:' + createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '');
	const unlink = vi.fn((path: string, done: (cause?: Error) => void) => {
		const denied =
			basename(path) === 'key' ? Object.assign(new Error('Permission denied'), { code: 3 }) : undefined;
		done(denied);
	});
	const rmdir = vi.fn((_path: string, done: (cause?: Error) => void) => done(new Error('Directory not empty')));
	const end = vi.fn();
	const sftp = {
		mkdir: (_path: string, _options: unknown, done: () => void) => done(),

		writeFile: (_path: string, _bytes: Buffer, _options: unknown, done: () => void) => done(),

		unlink,
		rmdir,
		end,
	} as unknown as SFTPWrapper;
	const script = vi.fn(async (_command: string) => ({ code: 0, stdout: '', stderr: '' }));
	const transfer = new RemoteTransfer(
		{ sftp: async () => sftp },
		{
			script,

			stream: async () => ({ code: 5 }),
		},
		new AbortController().signal,
	);
	await expect(
		transfer.copy({
			paths: ['/input/file.txt'],
			destination: '/output/staging',
			filesOnly: true,
			target: {
				host: 'localhost',
				port: 22,
				username: 'fixture',
				hostKey,
				fingerprint,
				authentication: { type: 'key', privateKey: 'fixture key', passphrase: 'fixture passphrase' },
			},
		}),
	).rejects.toMatchObject({ level: 'remote-exit', code: 5 });
	const probes = script.mock.calls
		.map(([command]) => command)
		.filter((command) => command.includes('StrictHostKeyChecking=yes'));
	expect(probes).toEqual([expect.stringContaining('/output/staging')]);
	expect(probes[0]).toContain('test');
	expect(unlink.mock.calls.map(([path]) => basename(path))).toEqual(['key', 'password', 'known_hosts', 'ssh-client']);
	expect(rmdir).toHaveBeenCalledOnce();
	expect(end).toHaveBeenCalledOnce();
});

// Native integration needs an isolated root-owned OpenSSH daemon; unit tests remain portable.
const nativeAvailable =
	process.getuid?.() === 0 &&
	['/usr/sbin/sshd', '/usr/bin/ssh', '/usr/bin/rsync', '/usr/bin/scp', '/usr/bin/ssh-keygen'].every(existsSync);
if (process.env.NEXUS_TEST_NATIVE_REQUIRED === '1' && !nativeAvailable)
	throw new Error('Required native transfer fixture is unavailable');
describe.skipIf(!nativeAvailable)('native OpenSSH transfers', () => {
	let root: string, daemon: ChildProcess, port: number, target: RemoteTransferTarget;
	const lifetime = new AbortController();
	const ssh = new Ssh(lifetime.signal, { report() {} });
	const scope = testScope();
	let connection: Awaited<ReturnType<typeof ssh.connect>>;
	let session: RemoteToolsSessionApi;
	let daemonLog = '';
	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), 'nexus-native-transfer-'));
		await promisify(execFile)('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(root, 'host')]);
		await promisify(execFile)('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(root, 'client')]);
		const raw = Buffer.from((await readFile(join(root, 'host.pub'), 'utf8')).split(' ')[1], 'base64');
		const fingerprint = 'SHA256:' + createHash('sha256').update(raw).digest('base64').replace(/=+$/, '');
		const reservation = createServer();
		await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
		port = (reservation.address() as { port: number }).port;
		await new Promise<void>((resolve) => reservation.close(() => resolve()));
		await mkdir('/run/sshd', { recursive: true });
		const config = [
			'Port ' + port,
			'ListenAddress 127.0.0.1',
			'HostKey ' + join(root, 'host'),
			'PidFile ' + join(root, 'pid'),
			'AuthorizedKeysFile ' + join(root, 'client.pub'),
			'StrictModes no',
			'PubkeyAuthentication yes',
			'PasswordAuthentication no',
			'KbdInteractiveAuthentication no',
			'UsePAM no',
			'PermitRootLogin yes',
			'Subsystem sftp internal-sftp',
		].join('\n');
		await writeFile(join(root, 'sshd_config'), config);
		daemon = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', join(root, 'sshd_config')], {
			stdio: ['ignore', 'ignore', 'pipe'],
		});
		daemon.stderr!.on('data', (chunk: Buffer) => {
			daemonLog = (daemonLog + chunk.toString()).slice(-16384);
		});
		const privateKey = await readFile(join(root, 'client'), 'utf8');
		target = {
			host: '127.0.0.1',
			port,
			username: userInfo().username,
			hostKey: Uint8Array.from(raw),
			fingerprint,
			authentication: { type: 'key', privateKey },
		};
		await vi.waitFor(
			async () => {
				connection = await ssh.connect({
					host: target.host,
					port,
					username: target.username,
					privateKey,

					hostVerifier: (key: Buffer) => Buffer.from(key).equals(raw),

					readyTimeout: 1000,
					signal: lifetime.signal,
				});
			},
			{ timeout: 5000, interval: 100 },
		);
		session = new RemoteTools(scope).bind(connection, scope);
	}, 15000);

	afterAll(async () => {
		await scope.stop();
		lifetime.abort();
		await ssh.close();
		daemon?.kill();
		if (daemon && daemon.exitCode === null)
			await new Promise<void>((resolve) => daemon.once('exit', () => resolve()));
		if (root) await rm(root, { recursive: true, force: true });
	});

	it('copies real bytes through native rsync and SCP, including spaces and shell metacharacters', async () => {
		const source = join(root, 'file $(not-a-command).txt');
		await writeFile(source, Buffer.alloc(3 * 1024 * 1024, 73));
		for (const method of ['rsync', 'scp'] as const) {
			const destination = join(root, 'stage ' + method);
			await mkdir(destination);
			const methods: string[] = [];
			const result = await session.copyFiles(
				{ paths: [source], destination, target, filesOnly: true, method },
				{
					signal: lifetime.signal,

					onMethod: (method) => methods.push(method),
				},
			);
			expect(result).toEqual({ state: 'copied', method });
			expect(methods).toEqual([method]);
			expect(await readFile(join(destination, source.split('/').pop()!))).toEqual(await readFile(source));
		}
	}, 20000);

	it('falls back only before dispatch, rejects untrusted host keys and preserves native exit codes', async () => {
		const source = join(root, 'source');
		await writeFile(source, 'content');
		const result = await session.copyFiles({
			paths: [source],
			destination: root,
			target: { ...target, port: 1 },
			filesOnly: true,
		});
		expect(result).toEqual({ state: 'unavailable', reason: 'unreachable' });
		expect(
			await session.copyFiles({
				paths: [source],
				destination: join(root, 'missing-stage'),
				target,
				filesOnly: true,
			}),
		).toEqual({ state: 'unavailable', reason: 'unreachable' });
		await expect(
			session.copyFiles({
				paths: [source],
				destination: root,
				target: { ...target, fingerprint: 'SHA256:' + 'a'.repeat(43) },
				filesOnly: true,
			}),
		).rejects.toMatchObject({ code: 'REMOTE_TOOLS_TRANSFER_HOST_KEY' });
		try {
			await expect(
				session.copyFiles({ paths: [source + '.missing'], destination: root, target, filesOnly: true }),
			).rejects.toMatchObject({ level: 'remote-exit' });
		} catch (cause) {
			// Fixture commands contain generated paths only; never capture authentication material.
			throw new Error(daemonLog, { cause });
		}
	}, 20000);
});
