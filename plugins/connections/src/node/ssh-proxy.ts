import { once } from 'node:events';
import { request } from 'node:http';
import { connect, isIPv6, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { domainToASCII } from 'node:url';
import { SocksClient } from 'socks';
import type { SshRoute } from '../shared/ssh-route-types.js';

interface Endpoint {
	readonly host: string;
	readonly port: number;
}

type ProxyRoute = Extract<SshRoute, { kind: 'proxy' }>;

type Password = { username: string; password: string };

/** Tunnels can fail while the caller resolves credentials and has no SSH client attached yet. */
export function guardTunnel<T extends Duplex>(socket: T): T {
	const ignore = () => {};

	socket.on('error', ignore);
	socket.once('close', () => socket.off('error', ignore));
	return socket;
}

export async function openProxy(
	route: ProxyRoute,
	destination: Endpoint,
	auth: Password | undefined,
	signal: AbortSignal,
): Promise<Duplex> {
	const host = destination.host.replace(/^\[|\]$/gu, '');
	const target = { host: isIPv6(host) ? host : domainToASCII(host) || host, port: destination.port };
	const proxy = { host: route.host.replace(/^\[|\]$/gu, ''), port: route.port };
	return route.protocol === 'socks5' ? openSocks(proxy, target, auth, signal) : openHttp(proxy, target, auth, signal);
}

async function openSocks(
	proxy: Endpoint,
	destination: Endpoint,
	auth: Password | undefined,
	signal: AbortSignal,
): Promise<Socket> {
	signal.throwIfAborted();
	if (auth && (Buffer.byteLength(auth.username) > 255 || Buffer.byteLength(auth.password) > 255))
		throw new Error('CONNECTIONS_PROXY_CREDENTIAL_INVALID');
	const socket = guardTunnel(connect(proxy));

	const abort = () => socket.destroy();

	signal.addEventListener('abort', abort, { once: true });
	try {
		await once(socket, 'connect', { signal });
		signal.throwIfAborted();
		const { socket: tunnel } = await SocksClient.createConnection({
			proxy: { ...proxy, type: 5, ...(auth && { userId: auth.username, password: auth.password }) },
			command: 'connect',
			destination,
			existing_socket: socket,
		});
		signal.throwIfAborted();
		return tunnel;
	} catch (cause) {
		socket.destroy();
		signal.throwIfAborted();
		if (cause instanceof Error && /authentication|invalid user/i.test(cause.message))
			throw new Error('CONNECTIONS_PROXY_AUTH_FAILED', { cause });
		throw cause;
	} finally {
		signal.removeEventListener('abort', abort);
	}
}

function openHttp(
	proxy: Endpoint,
	destination: Endpoint,
	auth: Password | undefined,
	signal: AbortSignal,
): Promise<Duplex> {
	if (auth?.username.includes(':')) return Promise.reject(new Error('CONNECTIONS_PROXY_CREDENTIAL_INVALID'));
	const authority =
		(isIPv6(destination.host) ? '[' + destination.host + ']' : destination.host) + ':' + destination.port;
	return new Promise((resolve, reject) => {
		const client = request({
			...proxy,
			method: 'CONNECT',
			path: authority,
			agent: false,
			signal,
			headers: {
				Host: authority,
				...(auth && {
					'Proxy-Authorization':
						'Basic ' + Buffer.from(auth.username + ':' + auth.password).toString('base64'),
				}),
			},
		});
		client.once('connect', (response, socket, head) => {
			if (signal.aborted || !response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
				socket.destroy();
				reject(
					signal.aborted
						? signal.reason
						: new Error(
								response.statusCode === 407
									? 'CONNECTIONS_PROXY_AUTH_FAILED'
									: 'CONNECTIONS_PROXY_FAILED',
							),
				);
				return;
			}
			guardTunnel(socket);
			if (head.length) socket.unshift(head);
			resolve(socket);
		});
		client.once('error', reject);
		client.end();
	});
}
