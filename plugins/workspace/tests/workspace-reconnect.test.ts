import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { SshConnectionState } from '@nexus-terminal/ssh/ssh-api';
import { WorkspaceService } from '../src/node/workspace-service';

const hostKey = Buffer.from('fixture-key');

const fingerprint = (key: Buffer) => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/u, '');

class Socket extends EventEmitter {
	readyState = 1;
	bufferedAmount = 0;
	send = vi.fn((_value: string | Buffer, callback?: () => void) => callback?.());
	ping = vi.fn();
	pause = vi.fn();
	resume = vi.fn();

	close(code = 1000) {
		if (this.readyState !== 1) return;
		this.readyState = 3;
		this.emit('close', code);
	}

	terminate() {
		this.close(1006);
	}
}

function ssh() {
	const listeners = new Set<(state: SshConnectionState) => void>();
	let state: SshConnectionState = { state: 'connected' };
	const channel = Object.assign(new EventEmitter(), {
		pause: vi.fn(),
		resume: vi.fn(),
		destroy: vi.fn(),
		write: vi.fn((_data: string) => true),
		setWindow: vi.fn(),
		destroyed: false,
	});
	const connection = {
		shell: vi.fn(async () => channel),
		close: vi.fn(async () => {}),

		getState: () => state,

		onStateChange(listener: (state: SshConnectionState) => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
	return {
		channel,
		connection,

		lose() {
			state = { state: 'failed', code: 'SSH_CONNECTION_RESET' };
			for (const listener of listeners) listener(state);
		},
	};
}

function fixture() {
	const id = randomUUID();
	let key: Buffer = hostKey;
	let credentialUpdatedAt = 0;
	const original = ssh();

	const config = { id, host: 'fixture', port: 22, name: 'Fixture', type: 'ssh', credentialId: randomUUID() };
	const dial = vi.fn(
		async (
			_config: unknown,
			options: {
				previousFingerprint?: string;
				hostKeyFingerprint?: string;
				jumpHostFingerprints?: Record<string, string>;
			},
		) => {
			const trusted = options.previousFingerprint ?? fingerprint(hostKey);
			const observed = fingerprint(key);
			if ((options.hostKeyFingerprint ?? trusted) !== observed)
				throw Object.assign(new Error(), {
					code: 'CONNECTIONS_TARGET_HOST_KEY_CHANGED',
					fingerprint: observed,
					previousFingerprint: trusted,
				});
			return { connection: original.connection, username: 'fixture', hostKey: key, fingerprint: observed };
		},
	);
	const scoped = vi.fn();
	const service = new WorkspaceService(
		...([
			{
				get: async () => config,

				dialTrustedSsh: dial,
			},
			{ get: async () => ({ updatedAt: credentialUpdatedAt }) },
			new AbortController().signal,
			{ report: vi.fn() },
			{
				bind(_connection: unknown, scope: { onDispose(fn: () => void): () => void }) {
					scope.onDispose(scoped);
					return {
						resetStatus: vi.fn(),

						openShell: () => ({
							isAtPrompt: false,

							ensureHook: async () => {},

							filterOutput: (data: Buffer) => data,

							noteUserInput: vi.fn(),
							onAttachmentReleased: vi.fn(),
							close: vi.fn(),
						}),
					};
				},
			},
		] as unknown as ConstructorParameters<typeof WorkspaceService>),
	);
	return {
		service,
		original,
		dial,
		scoped,

		create: () => service.create({ connectionId: id }),

		async attach(id: string) {
			const socket = new Socket();
			await service.attach(id, socket as unknown as WebSocket);
			return socket;
		},

		changeKey(value: Buffer) {
			key = value;
		},

		changeCredential() {
			credentialUpdatedAt++;
		},
	};
}

it('reattaches the same SSH, then replaces a genuine loss while fencing inputs from the prior shell', async () => {
	const f = fixture();
	try {
		const session = await f.create();
		const first = await f.attach(session.id);
		f.original.channel.emit('data', Buffer.from('terminal history'));
		await vi.waitFor(() =>
			expect(first.send).toHaveBeenCalledWith(Buffer.from('terminal history'), expect.any(Function)),
		);
		first.terminate();
		const socket = await f.attach(session.id);
		expect(socket.send).toHaveBeenCalledWith(expect.stringContaining('terminal history'));
		expect(f.dial).toHaveBeenCalledOnce();
		expect(f.original.connection.close).not.toHaveBeenCalled();

		const fresh = ssh();
		f.dial.mockImplementationOnce(async (_config, options) => {
			expect(options.previousFingerprint).toBe(fingerprint(hostKey));
			return { connection: fresh.connection, username: 'fixture', hostKey, fingerprint: fingerprint(hostKey) };
		});
		f.original.lose();
		expect(f.service.list()[0]).toMatchObject({ id: session.id, terminal: 'lost', state: 'attached' });
		expect(() => f.service.terminalDirectory(session.id)).toThrow('WORKSPACE_SESSION_DISCONNECTED');
		expect(socket.send).toHaveBeenCalledWith(expect.stringContaining('ssh-lost'));
		const signal = new AbortController().signal;
		await f.service.reconnect(session.id, { manual: true }, signal);
		expect(socket.send).toHaveBeenCalledWith(expect.stringContaining('terminal history'));
		expect(f.service.list()[0]).toMatchObject({ id: session.id, terminal: 'running', state: 'attached' });
		expect(f.scoped).toHaveBeenCalledOnce();
		expect(f.original.connection.close).toHaveBeenCalledOnce();
		expect(f.dial).toHaveBeenCalledTimes(2);
		socket.emit('message', JSON.stringify({ type: 'input', data: 'old', generation: 0 }), false);
		socket.emit('message', JSON.stringify({ type: 'input', data: 'new', generation: 1 }), false);
		expect(fresh.channel.write.mock.calls).toEqual([['new']]);
	} finally {
		await f.service.dispose();
	}
});

it('keeps one recovery in flight, cancels on tab release, and closes a connection that arrives late', async () => {
	const f = fixture();
	try {
		const session = await f.create();
		await f.attach(session.id);
		f.original.lose();
		const ready = Promise.withResolvers<void>();
		const late = Promise.withResolvers<Awaited<ReturnType<typeof f.dial>>>();
		const replacement = ssh();
		f.dial.mockImplementationOnce((_config, options) => {
			ready.resolve();
			return late.promise;
		});
		const signal = new AbortController().signal;
		const pending = f.service.reconnect(session.id, { manual: true }, signal).catch((error) => error);
		await ready.promise;
		await expect(f.service.reconnect(session.id, { manual: true }, signal)).rejects.toMatchObject({
			code: 'WORKSPACE_SESSION_BUSY',
		});
		const close = f.service.release(session.id);
		late.resolve({
			connection: replacement.connection,
			username: 'fixture',
			hostKey,
			fingerprint: fingerprint(hostKey),
		});
		expect(await pending).toMatchObject({ name: 'AbortError' });
		await close;
		expect(f.service.list()).toEqual([]);
		expect(replacement.connection.close).toHaveBeenCalledOnce();
		expect(replacement.connection.shell).not.toHaveBeenCalled();
	} finally {
		await f.service.dispose();
	}
});

it('resumes the terminal WebSocket when its backpressured shell exits while SSH is still connected', async () => {
	const f = fixture();
	try {
		const session = await f.create();
		const socket = await f.attach(session.id);
		f.original.channel.write.mockReturnValueOnce(false);
		socket.emit('message', JSON.stringify({ type: 'input', data: 'exit\r', generation: 0 }), false);
		expect(socket.pause).toHaveBeenCalledOnce();
		f.original.channel.emit('close');
		expect(socket.resume).toHaveBeenCalledOnce();
		expect(f.service.list()[0]).toMatchObject({ state: 'attached', terminal: 'closed' });
		expect(f.original.connection.close).not.toHaveBeenCalled();
	} finally {
		await f.service.dispose();
	}
});

it('requires trust for a changed final fingerprint', async () => {
	const f = fixture();
	try {
		const session = await f.create();
		await f.attach(session.id);
		f.original.lose();
		const changed = Buffer.from('changed-host');
		f.changeKey(changed);
		const signal = new AbortController().signal;
		await expect(f.service.reconnect(session.id, { manual: false }, signal)).rejects.toMatchObject({
			code: 'WORKSPACE_HOST_KEY_CHANGED',
			fingerprint: fingerprint(changed),
			previousFingerprint: fingerprint(hostKey),
		});
		const replacement = ssh();
		f.dial.mockImplementationOnce(async (_config, options) => {
			expect(options.hostKeyFingerprint).toBe(fingerprint(changed));
			return {
				connection: replacement.connection,
				username: 'fixture',
				hostKey,
				fingerprint: fingerprint(hostKey),
			};
		});
		await f.service.reconnect(session.id, { manual: true, hostKeyFingerprint: fingerprint(changed) }, signal);
	} finally {
		await f.service.dispose();
	}
});

it('pauses automatic recovery when stored credentials change and preserves a jump confirmation target', async () => {
	const f = fixture();
	try {
		const session = await f.create();
		await f.attach(session.id);
		f.original.lose();
		f.changeCredential();
		const signal = new AbortController().signal;
		await expect(f.service.reconnect(session.id, { manual: false }, signal)).rejects.toMatchObject({
			code: 'WORKSPACE_RECONNECT_CREDENTIAL_CHANGED',
		});
		expect(f.dial).toHaveBeenCalledOnce();

		const connectionId = randomUUID();
		f.dial.mockRejectedValueOnce({
			code: 'CONNECTIONS_JUMP_HOST_KEY_CONFIRM',
			connectionId,
			fingerprint: fingerprint(hostKey),
			host: 'jump.test',
			port: 2222,
		});
		await expect(f.service.reconnect(session.id, { manual: true }, signal)).rejects.toMatchObject({
			code: 'WORKSPACE_HOST_KEY_CONFIRM',
			fingerprint: fingerprint(hostKey),
			jump: { connectionId, host: 'jump.test', port: 2222 },
		});
		const fresh = ssh();
		f.dial.mockImplementationOnce(async (_config, options) => {
			expect(options).toMatchObject({ jumpHostFingerprints: { [connectionId]: fingerprint(hostKey) } });
			expect(options.previousFingerprint).toBe(fingerprint(hostKey));
			return { connection: fresh.connection, username: 'fixture', hostKey, fingerprint: fingerprint(hostKey) };
		});
		await f.service.reconnect(
			session.id,
			{ manual: true, jumpHostFingerprints: { [connectionId]: fingerprint(hostKey) } },
			signal,
		);
		expect(f.service.list()[0].terminal).toBe('running');
	} finally {
		await f.service.dispose();
	}
});
