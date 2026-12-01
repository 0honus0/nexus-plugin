import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as httpServer } from 'node:http';
import { connect, createServer, type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import type { CredentialsApi } from '@nexus-terminal/credentials/credentials-api';
import ssh2, { type Connection as SshPeer } from 'ssh2';
import { Credentials } from '../../credentials/src/node/credentials-api.js';
import { Ssh } from '../../ssh/src/node/ssh-api.js';
import { fingerprint, SshRouting } from '../src/node/ssh-routing.js';
import type { Connection } from '../src/shared/connection-types.js';
import type { SshRoute } from '../src/shared/ssh-route-types.js';

const loopback = '127.0.0.1';

function makeProfile(port: number, credentialId: string | null, route?: SshRoute): Connection {
	return {
		id: randomUUID(),
		name: 'Fixture',
		type: 'ssh',
		host: loopback,
		port,
		credentialId,
		username: '',
		domain: '',
		notes: '',
		tags: [],
		route,
		createdAt: 0,
		updatedAt: 0,
	};
}

async function fixture(context: TestContext, redirectTo?: number, holdAuthentication = false) {
	const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
	const parsed = ssh2.utils.parseKey(key);
	assert(!(parsed instanceof Error));
	const peers = new Set<SshPeer>();
	const requests = { connections: 0, credentials: 0, forwarded: 0, channels: 0 };
	const authStarted = Promise.withResolvers<void>();
	const sshServer = new ssh2.Server({ hostKeys: [key] }, (peer) => {
		requests.connections++;
		peers.add(peer);
		peer.on('error', () => {});
		peer.on('close', () => peers.delete(peer));
		peer.on('authentication', (event) => {
			if (event.method === 'password') {
				requests.credentials++;
				authStarted.resolve();
				if (holdAuthentication) return;
				if (event.username === 'tester' && event.password === 'fixture-secret') {
					event.accept();
					return;
				}
			}
			event.reject(['password']);
		});
		peer.on('ready', () => {
			peer.on('session', (_accept, reject) => {
				requests.channels++;
				reject();
			});
			peer.on('tcpip', (accept, reject, info) => {
				requests.forwarded++;
				if (!redirectTo || info.destPort !== redirectTo || info.destIP !== loopback) {
					reject();
					return;
				}
				const channel = accept();
				const upstream = connect(redirectTo, loopback);
				upstream.on('error', () => channel.destroy());
				channel.on('error', () => upstream.destroy());
				channel.once('close', () => upstream.destroy());
				upstream.once('close', () => channel.destroy());
				upstream.pipe(channel).pipe(upstream);
			});
		});
	});
	await new Promise<void>((resolve) => sshServer.listen(0, loopback, resolve));
	context.after(async () => {
		for (const peer of peers) peer.end();
		await new Promise<void>((resolve, reject) => sshServer.close((error) => (error ? reject(error) : resolve())));
	});
	return {
		port: (sshServer.address() as AddressInfo).port,
		fingerprint: fingerprint(parsed.getPublicSSH()),
		requests,
		peers,
		authStarted: authStarted.promise,
	};
}

function setup(context: TestContext, beforeRemember?: (signal: AbortSignal) => Promise<void>) {
	const controller = new AbortController();
	const ssh = new Ssh(controller.signal, { report() {} });
	context.after(async () => {
		controller.abort();
		await ssh.close();
	});
	const auth = new Map<string, Awaited<ReturnType<CredentialsApi['resolve']>>>();
	const profiles = new Map<string, Connection>();
	const keys = new Map<string, string>();
	const credentialValidation = new Credentials(
		{ database: {} as never, crypto: {} as never },
		ssh,
		controller.signal,
		() => {},
	);
	const routing = new SshRouting(
		ssh,
		{
			async resolve(id: string) {
				const credential = auth.get(id);
				if (!credential) throw new Error('CREDENTIALS_NOT_FOUND');
				return credential;
			},

			prepareForUse: (input) => credentialValidation.prepareForUse(input),
		},
		{
			async get(id) {
				return profiles.get(id);
			},

			async hostKey(hop) {
				return keys.get(hop.id);
			},

			async rememberHostKeys(entries, signal) {
				await beforeRemember?.(signal);
				signal.throwIfAborted();
				for (const { hop, observed } of entries) keys.set(hop.id, observed);
			},
		},
		controller.signal,
	);

	const credential = (password = 'fixture-secret') => {
		const id = randomUUID();
		auth.set(id, { name: 'Fixture', type: 'password', username: 'tester', password });
		return id;
	};

	return { routing, credential, profiles, keys };
}

async function allClosed(...fixtures: Awaited<ReturnType<typeof fixture>>[]) {
	const deadline = AbortSignal.timeout(3000);
	while (fixtures.some(({ peers }) => peers.size)) {
		deadline.throwIfAborted();
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

test(
	'verifies two ordered jump hosts individually and closes every SSH transport',
	{ timeout: 10000 },
	async (context) => {
		const destination = await fixture(context);
		const second = await fixture(context, destination.port);
		const first = await fixture(context, second.port);
		const { routing, credential, profiles, keys } = setup(context);
		const login = credential();
		const firstHop = makeProfile(first.port, login);
		const secondHop = makeProfile(second.port, login);
		profiles.set(firstHop.id, firstHop);
		profiles.set(secondHop.id, secondHop);
		const target = makeProfile(destination.port, login, {
			kind: 'jump',
			connectionIds: [firstHop.id, secondHop.id],
		});
		const allowed = { [firstHop.id]: first.fingerprint, [secondHop.id]: second.fingerprint };

		const hostVerifier = (key: Buffer) => fingerprint(key) === destination.fingerprint;

		profiles.set(secondHop.id, {
			...secondHop,
			route: { kind: 'proxy', protocol: 'socks5', host: loopback, port: 1080, credentialId: null },
		});
		await assert.rejects(routing.dial(target, { hostVerifier }), {
			stage: 'route',
			code: 'CONNECTIONS_JUMP_INVALID',
			connectionId: secondHop.id,
		});
		assert.equal(first.requests.connections, 0);
		profiles.set(secondHop.id, secondHop);

		await assert.rejects(routing.dial(target, { hostVerifier }), {
			stage: 'jump',
			code: 'CONNECTIONS_JUMP_HOST_KEY_CONFIRM',
			connectionId: firstHop.id,
			fingerprint: first.fingerprint,
		});
		assert.equal(first.requests.credentials, 0);
		await assert.rejects(
			routing.dial(target, { hostVerifier, jumpHostFingerprints: { [firstHop.id]: first.fingerprint } }),
			{
				stage: 'jump',
				code: 'CONNECTIONS_JUMP_HOST_KEY_CONFIRM',
				connectionId: secondHop.id,
				fingerprint: second.fingerprint,
			},
		);
		assert.equal(second.requests.credentials, 0);
		assert.equal(destination.requests.connections, 0);
		assert.equal(keys.size, 0);
		await allClosed(first, second, destination);

		const temporary = await routing.dial(target, { hostVerifier, jumpHostFingerprints: allowed });
		assert.equal(temporary.username, 'tester');
		const { close, getState } = temporary.connection;
		assert.equal(getState().state, 'connected');
		await close();
		await allClosed(first, second, destination);
		assert.equal(keys.size, 0);
		assert.equal(destination.requests.channels, 0);

		const remembered = await routing.dial(
			target,
			{ hostVerifier, jumpHostFingerprints: allowed },
			{ rememberJumpHosts: [firstHop.id, secondHop.id] },
		);
		await remembered.connection.close();
		assert.deepEqual(Object.fromEntries(keys), allowed);
		const next = await routing.dial(target, { hostVerifier });
		await next.connection.close();
		await allClosed(first, second, destination);

		keys.set(firstHop.id, destination.fingerprint);
		await assert.rejects(routing.dial(target, { hostVerifier }), {
			stage: 'jump',
			code: 'CONNECTIONS_JUMP_HOST_KEY_CHANGED',
			previousFingerprint: destination.fingerprint,
		});
		await allClosed(first, second, destination);
	},
);

test('discards pending jump trust if the target closes during storage', { timeout: 10000 }, async (context) => {
	const destination = await fixture(context);
	const jump = await fixture(context, destination.port);
	const writing = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<void>();
	const { routing, credential, profiles, keys } = setup(context, (signal) => {
		writing.resolve(signal);
		return release.promise;
	});
	const login = credential();
	const hop = makeProfile(jump.port, login);
	profiles.set(hop.id, hop);
	const target = makeProfile(destination.port, login, { kind: 'jump', connectionIds: [hop.id] });
	const rejected = assert.rejects(
		routing.dial(
			target,
			{
				hostVerifier: (key) => fingerprint(key) === destination.fingerprint,

				jumpHostFingerprints: { [hop.id]: jump.fingerprint },
			},
			{ rememberJumpHosts: [hop.id] },
		),
		{ stage: 'target', code: 'SSH_CONNECTION_CLOSED' },
	);
	try {
		const signal = await writing.promise;
		const disconnected = once(signal, 'abort', { signal: AbortSignal.timeout(3000) });
		for (const peer of destination.peers) peer.end();
		await disconnected;
	} finally {
		release.resolve();
		await rejected;
	}
	assert.equal(keys.size, 0);
	await allClosed(jump, destination);
});

test(
	'reports authentication failures at the correct hop and aborts stalled authentication',
	{ timeout: 10000 },
	async (context) => {
		const destination = await fixture(context, undefined, true);
		const jump = await fixture(context, destination.port);
		const { routing, credential, profiles, keys } = setup(context);
		const correct = credential();
		const hop = makeProfile(jump.port, credential('wrong'));
		profiles.set(hop.id, hop);
		keys.set(hop.id, jump.fingerprint);
		const target = makeProfile(destination.port, correct, { kind: 'jump', connectionIds: [hop.id] });

		const hostVerifier = (key: Buffer) => fingerprint(key) === destination.fingerprint;

		await assert.rejects(routing.dial(target, { hostVerifier }), {
			stage: 'jump',
			code: 'SSH_AUTHENTICATION_FAILED',
		});
		assert.equal(jump.requests.forwarded, 0);
		profiles.set(hop.id, { ...hop, credentialId: correct });
		const cancel = new AbortController();
		const pending = routing.dial(target, { hostVerifier, signal: cancel.signal });
		await destination.authStarted;
		cancel.abort();
		await assert.rejects(pending, { name: 'AbortError' });
		await allClosed(jump, destination);
		assert.equal(destination.requests.channels, 0);
	},
);

function bridge(socket: NodeJS.ReadWriteStream & { destroy: () => void }, targetPort: number, first?: Buffer) {
	const upstream = connect(targetPort, loopback);
	socket.on('error', () => upstream.destroy());
	upstream.on('error', () => socket.destroy());
	socket.once('close', () => upstream.destroy());
	upstream.once('close', () => socket.destroy());
	if (first?.length) upstream.write(first);
	socket.pipe(upstream).pipe(socket);
}

test(
	'routes real SSH through proxy protocols and closes a stalled proxy on cancellation',
	{ timeout: 10000 },
	async (context) => {
		const destination = await fixture(context);
		const { routing, credential } = setup(context);
		const login = credential(),
			proxyAuth = credential('proxy-secret');
		const expected = 'Basic ' + Buffer.from('tester:proxy-secret').toString('base64');
		let httpAccepted = 0,
			socksAccepted = 0;
		const http = httpServer();
		http.on('connect', (request, socket, head) => {
			assert.equal(request.url, loopback + ':' + destination.port);
			if (request.headers['proxy-authorization'] !== expected) {
				socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
				return;
			}
			httpAccepted++;
			socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
			bridge(socket, destination.port, head);
		});
		const socks = createServer((socket) => {
			function receiveRequest() {
				socket.once('data', (request) => {
					assert(Buffer.isBuffer(request));
					assert.deepEqual([...request.subarray(0, 8)], [5, 1, 0, 1, 127, 0, 0, 1]);
					assert.equal(request.readUInt16BE(8), destination.port);
					socksAccepted++;
					socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
					bridge(socket, destination.port, request.subarray(10));
				});
			}

			socket.once('data', (hello) => {
				assert(Buffer.isBuffer(hello));
				assert.equal(hello[0], 5);
				assert(hello.subarray(2).includes(2));
				socket.write(Buffer.from([5, 2]));
				socket.once('data', (auth) => {
					assert(Buffer.isBuffer(auth));
					assert.deepEqual(
						auth,
						Buffer.concat([
							Buffer.from([1, 6]),
							Buffer.from('tester'),
							Buffer.from([12]),
							Buffer.from('proxy-secret'),
						]),
					);
					socket.write(Buffer.from([1, 0]));
					receiveRequest();
				});
			});
		});
		const stallStarted = Promise.withResolvers<void>();
		const stallClosed = Promise.withResolvers<void>();
		const stalled = createServer((socket) => {
			socket.resume();
			socket.once('data', () => stallStarted.resolve());
			socket.once('close', () => stallClosed.resolve());
		});
		for (const server of [http, socks, stalled]) {
			server.listen(0, loopback);
			await once(server, 'listening');
			context.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
		}

		const hostVerifier = (key: Buffer) => fingerprint(key) === destination.fingerprint;

		const httpRoute = {
			kind: 'proxy',
			protocol: 'http-connect',
			host: loopback,
			port: (http.address() as AddressInfo).port,
			credentialId: proxyAuth,
		} as const;
		const socksRoute = {
			kind: 'proxy',
			protocol: 'socks5',
			host: loopback,
			port: (socks.address() as AddressInfo).port,
			credentialId: null,
		} as const;

		await assert.rejects(
			routing.dial(makeProfile(destination.port, login, { ...httpRoute, credentialId: null }), { hostVerifier }),
			{ stage: 'proxy', code: 'CONNECTIONS_PROXY_AUTH_FAILED' },
		);
		for (const route of [httpRoute, { ...socksRoute, credentialId: proxyAuth }]) {
			const opened = await routing.dial(makeProfile(destination.port, login, route), {
				hostVerifier,
				readyTimeout: 1000,
			});
			try {
				await new Promise((resolve) => setTimeout(resolve, 1100));
				assert.equal(opened.connection.getState().state, 'connected');
			} finally {
				await opened.connection.close();
			}
		}
		assert.equal(httpAccepted, 1);
		assert.equal(socksAccepted, 1);
		const badTarget = makeProfile(destination.port, credential('wrong'), httpRoute);
		await assert.rejects(routing.dial(badTarget, { hostVerifier }), {
			stage: 'target',
			code: 'SSH_AUTHENTICATION_FAILED',
		});
		const cancel = new AbortController();
		const pending = routing.dial(
			makeProfile(destination.port, login, { ...socksRoute, port: (stalled.address() as AddressInfo).port }),
			{ hostVerifier, signal: cancel.signal },
		);
		await stallStarted.promise;
		cancel.abort();
		await assert.rejects(pending, { name: 'AbortError' });
		await stallClosed.promise;
		await allClosed(destination);
		assert.equal(destination.requests.channels, 0);
	},
);
