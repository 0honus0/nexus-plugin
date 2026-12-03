import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import ssh2, { type Connection, type ServerChannel } from 'ssh2';
import { mountTestSftp } from './sftp-server.js';
import { statusSample } from './status-sample.js';

export async function startWorkspaceSsh(
	resources: AsyncDisposableStack,
	directory: string,
	options: {
		beforeRead?: (path: string) => Promise<void>;
		acceptAuthentication?: () => boolean | Promise<boolean>;
		sftpOnly?: boolean;
	} = {},
) {
	const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
	const parsed = ssh2.utils.parseKey(key);
	if (parsed instanceof Error) throw parsed;

	const fingerprint =
		'SHA256:' + createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=+$/u, '');
	const channels: ServerChannel[] = [];
	const shellPeers = new WeakMap<ServerChannel, Connection>();
	const peers = new Set<Connection>();
	const terminalRequests = { pty: 0, shell: 0, exec: 0 };
	let samples = 0;
	const server = new ssh2.Server({ hostKeys: [key] }, (peer) => {
		peers.add(peer);
		peer.on('error', () => {});
		peer.once('close', () => peers.delete(peer));
		peer.on('authentication', (request) => {
			if (
				request.method !== 'password' ||
				request.username !== 'fixture' ||
				request.password !== 'fixture-only'
			) {
				request.reject(['password']);
				return;
			}
			void Promise.resolve(options.acceptAuthentication?.() ?? true)
				.then((accepted) => {
					if (!peers.has(peer)) return;
					if (accepted) request.accept();
					else request.reject(['password']);
				})
				.catch(() => peer.end());
		});
		peer.on('ready', () =>
			peer.on('session', (accept) => {
				const session = accept();
				session.on('pty', (allow, reject) => {
					terminalRequests.pty++;
					if (options.sftpOnly) reject?.();
					else allow?.();
				});
				session.on('window-change', (allow) => allow?.());
				session.on('shell', (allow, reject) => {
					terminalRequests.shell++;
					if (options.sftpOnly) return reject();
					const shell = allow();
					shell.resume();
					channels.push(shell);
					shellPeers.set(shell, peer);
				});
				session.on('exec', (allow, reject, info) => {
					terminalRequests.exec++;
					// Only the synthetic Linux sample is emulated. Nothing executes on the test host.
					if (options.sftpOnly || !info.command.includes('__NEXUS_STATUS_MEMINFO__')) return reject();
					const channel = allow();
					channel.write(statusSample(++samples));
					channel.exit(0);
					channel.end();
				});
				mountTestSftp(session, directory, options.beforeRead);
			}),
		);
	});
	resources.defer(async () => {
		for (const peer of peers) peer.end();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	server.listen(0, '0.0.0.0');
	await once(server, 'listening');
	return { fingerprint, channels, peers, shellPeers, terminalRequests, port: (server.address() as AddressInfo).port };
}
