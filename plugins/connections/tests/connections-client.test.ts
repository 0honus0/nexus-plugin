import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { ConnectionsClient } from '../src/browser/connections-client-api.js';
import { parseQuickAddress } from '../../../shared/browser/connections/ssh-address.mjs';
import { ConnectionInputSchema, ConnectionSchema, type ConnectionCatalog } from '../src/shared/connection-types.js';

test('合并目录请求并丢弃读取期间被新修订替代的结果', async () => {
	type Snapshot = ConnectionCatalog & { revision: number };
	const first = Promise.withResolvers<Snapshot>();
	const second = Promise.withResolvers<Snapshot>();
	const firstRequest = Promise.withResolvers<void>();
	const secondRequest = Promise.withResolvers<void>();
	let calls = 0;
	let publish!: (value: { revision: number }) => void;
	const client = new ConnectionsClient({
		signal: new AbortController().signal,

		use() {},

		app: {
			state: {
				subscribe(_name: string, _schema: unknown, observer: { updated: typeof publish }) {
					publish = observer.updated;
				},
			},
			http: {
				json() {
					calls++;
					if (calls === 1) {
						firstRequest.resolve();
						return first.promise;
					}
					secondRequest.resolve();
					return second.promise;
				},
			},
		},
	} as unknown as PluginContextApi);

	const shared = client.refresh();
	const view = new AbortController();
	const waiting = assert.rejects(client.refresh(view.signal), { name: 'AbortError' });
	await firstRequest.promise;
	view.abort();
	await waiting;
	assert.equal(calls, 1);
	publish({ revision: 2 });
	first.resolve({ revision: 1, connections: [], tags: [] });
	await secondRequest.promise;
	assert.equal(client.loaded.value, false);

	second.resolve({ revision: 2, connections: [], tags: [] });
	await shared;
	assert.equal(client.loaded.value, true);
	assert.equal(client.requests.value, 0);
	publish({ revision: 2 });
	await Promise.resolve();
	assert.equal(calls, 2);
});

test('retrying an initial failed subscription restores live updates', async () => {
	let subscriptions = 0;
	let reads = 0;
	let publish!: (value: { revision: number }) => void;
	const client = new ConnectionsClient({
		signal: new AbortController().signal,

		use() {},

		app: {
			state: {
				subscribe(_name: string, _schema: unknown, observer: { updated: typeof publish }) {
					if (++subscriptions === 1) throw new Error('fixture subscription failure');
					publish = observer.updated;
				},
			},
			http: {
				async json() {
					return { revision: ++reads, connections: [], tags: [] };
				},
			},
			log: { report() {} },
		},
	} as unknown as PluginContextApi);
	await assert.rejects(client.refresh(), /fixture subscription failure/u);
	await client.refresh();
	assert.equal(subscriptions, 2);
	assert.equal(reads, 1);
	publish({ revision: 2 });
	await client.refresh();
	assert.equal(reads, 2);
});

test('reads the new revision if its notice arrives as the previous catalog settles', async () => {
	const started = Promise.withResolvers<void>();
	const response = Promise.withResolvers<ConnectionCatalog & { revision: number }>();
	let reads = 0;
	let observer!: { updated(value: { revision: number }): void };
	const client = new ConnectionsClient({
		signal: new AbortController().signal,

		use() {},

		app: {
			state: {
				subscribe(_name: string, _schema: unknown, next: typeof observer) {
					observer = next;
				},
			},
			http: {
				json() {
					if (++reads !== 1) return { revision: 2, connections: [], tags: [] };
					started.resolve();
					return response.promise;
				},
			},
			log: { report() {} },
		},
	} as unknown as PluginContextApi);
	const reading = client.refresh();
	await started.promise;
	response.resolve({ revision: 1, connections: [], tags: [] });
	queueMicrotask(() => observer.updated({ revision: 2 }));
	await reading;
	assert.equal(reads, 2);
});

test('keeps a newly saved connection visible while waiting for the first complete catalog', async () => {
	const input = ConnectionInputSchema.parse({ name: 'New', type: 'vnc', host: 'localhost', port: 5900 });
	const saved = { ...input, id: '683ac983-e9cf-4cab-8d4a-4d91e5581617', createdAt: 1, updatedAt: 1 };
	const existing = { ...saved, id: 'f89f14a1-792d-48ea-93c7-3c34ec7bb37c', name: 'Existing' };
	const read = Promise.withResolvers<ConnectionCatalog & { revision: number }>();
	const signal = new AbortController().signal;
	const client = new ConnectionsClient({
		signal,

		use() {},

		app: {
			state: { subscribe() {} },
			http: {
				json: (_path: string, _schema: unknown, options?: RequestInit) =>
					options?.method ? saved : read.promise,
			},
			tasks: { run: (work: (signal: AbortSignal) => Promise<unknown>) => work(signal) },
			log: { report() {} },
		},
	} as unknown as PluginContextApi);
	assert.deepEqual(await client.create(input), saved);
	assert.deepEqual(client.catalog.value.connections, [saved]);
	assert.equal(client.loaded.value, false);
	read.resolve({ revision: 2, connections: [existing, saved], tags: [] });
	await client.refresh();
	assert.equal(client.loaded.value, true);
	assert.deepEqual(client.catalog.value.connections, [existing, saved]);
});

test('only the latest editor request can open the connection manager and a stale dismissal keeps the newer request', async () => {
	const first = ConnectionSchema.parse({
		id: '683ac983-e9cf-4cab-8d4a-4d91e5581617',
		name: 'First',
		type: 'ssh',
		host: 'localhost',
		port: 22,
		createdAt: 1,
		updatedAt: 1,
	});
	const second = { ...first, id: 'f89f14a1-792d-48ea-93c7-3c34ec7bb37c', name: 'Second' };
	const snapshot = { revision: 1, connections: [first, second], tags: [] };
	const pending = Promise.withResolvers<typeof snapshot>();
	const opened: string[] = [];
	let failOpen = false;
	const client = new ConnectionsClient({
		signal: new AbortController().signal,

		use() {},

		app: {
			state: { subscribe() {} },
			http: { json: () => pending.promise },
			windows: {
				open(id: string) {
					if (failOpen) throw new Error('fixture window unavailable');
					opened.push(id);
				},
			},
		},
	} as unknown as PluginContextApi);
	await using resources = new AsyncDisposableStack();
	const controller = new AbortController();
	resources.defer(() => controller.abort());
	const firstRequest = client.openEditor(first.id, controller.signal);
	const secondRequest = client.openEditor(second.id, controller.signal);
	pending.resolve(snapshot);
	await Promise.all([firstRequest, secondRequest]);
	assert.deepEqual(opened, ['main']);
	const request = client.editorRequest.value!;
	assert.equal(request.connectionId, second.id);

	failOpen = true;
	await assert.rejects(client.openEditor(first.id, controller.signal), /fixture window unavailable/u);
	assert.equal(client.editorRequest.value, request);
	failOpen = false;
	await client.openEditor(first.id, controller.signal);
	client.clearEditorRequest(request);
	assert.equal(client.editorRequest.value?.connectionId, first.id);
});

test('parseQuickAddress splits ssh commands, user@host:port, and IPv6 endpoints safely', () => {
	assert.deepEqual(parseQuickAddress('ssh -p 2222 root@192.168.1.10'), {
		host: '192.168.1.10',
		port: 2222,
		username: 'root',
	});
	assert.deepEqual(parseQuickAddress('ubuntu@[2001:db8::1]:2200'), {
		host: '2001:db8::1',
		port: 2200,
		username: 'ubuntu',
	});
	assert.deepEqual(parseQuickAddress('10.0.0.5:2202'), {
		host: '10.0.0.5',
		port: 2202,
	});
	assert.equal(parseQuickAddress('2001:db8::1'), undefined);
	assert.equal(parseQuickAddress('example.com'), undefined);
	for (const value of ['ssh -p 0 example.com', 'ssh -pinvalid example.com', 'ssh://host:65536', 'user@[::1]:text'])
		assert.equal(parseQuickAddress(value), undefined);
});

test('SSH import extracts connection fields from shorthand and OpenSSH arguments', () => {
	const expected = { host: 'example.com', port: 9902, username: 'root' };
	for (const value of [
		'root@example.com -p9902',
		'root@example.com -p 9902',
		'-p 9902 root@example.com',
		'root@example.com:9902',
		'ssh://root@example.com:9902',
		'ssh -lroot -p9902 -- example.com',
		'ssh -o "Port 9902" -oUser=root example.com',
		'ssh -i "$HOME/My key" -p9902 "root@example.com"',
		'ssh -p9902 root@example.com echo -p1234',
	]) {
		assert.deepEqual(parseQuickAddress(value), expected, value);
	}

	assert.deepEqual(parseQuickAddress('example.com', { allowBareHost: true }), { host: 'example.com' });
	assert.deepEqual(parseQuickAddress('2001:db8::1', { allowBareHost: true }), { host: '2001:db8::1' });
	for (const value of [
		'root@example.com -p',
		'root@example.com -p65536',
		'root@example.com another.example.com',
		'ssh root@$HOST',
		'ssh root@example.com; echo invalid',
	]) {
		assert.equal(parseQuickAddress(value, { allowBareHost: true }), undefined, value);
	}
});
