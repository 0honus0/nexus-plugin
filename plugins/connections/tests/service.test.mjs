import assert from 'node:assert/strict';
import test from 'node:test';
import { ref, shallowRef } from 'vue';
import { PluginHttpError } from 'nexus-terminal/browser';
import { ConnectionsClient } from '../src/browser/connections-client-api.ts';

const id = crypto.randomUUID();
const auth = crypto.randomUUID();
const input = {
	type: 'ssh',
	host: 'fixture.invalid',
	port: 22,
	name: 'fixture',
	credentialId: null,
	domain: '',
	username: '',
};
const saved = { ...input, id, tags: ['A'], notes: 'internal', credentialId: auth, createdAt: 10, updatedAt: 11 };
const credential = { id: auth, name: 'key', username: 'guest', type: 'privateKey' };

test('host trust accumulates jump and target confirmations without modifying earlier decisions', () => {
	const { service } = new ConnectionsClient({ use() {} });
	const jump = { fingerprint: 'first', jump: { connectionId: id } };
	const previous = service.acceptHost({}, jump);
	const target = service.acceptHost(previous, { fingerprint: 'target' });
	const replaced = service.acceptHost(target, { ...jump, fingerprint: 'updated' });
	assert.deepEqual(previous, { jumpHostFingerprints: { [id]: 'first' } });
	assert.deepEqual(target, { jumpHostFingerprints: { [id]: 'first' }, hostKeyFingerprint: 'target' });
	assert.deepEqual(replaced, { jumpHostFingerprints: { [id]: 'updated' }, hostKeyFingerprint: 'target' });
});

test('published metadata excludes edit state, responds to newly loaded credentials and leaves other consumers alive', async () => {
	const owner = new AbortController();
	const binding = new AbortController();
	const first = new AbortController();
	const second = new AbortController();
	const started = Promise.withResolvers();
	const gate = Promise.withResolvers();
	let reads = 0;
	let rebind;
	const credentials = {
		items: shallowRef([]),
		loaded: ref(false),

		async refresh() {},
	};
	const client = new ConnectionsClient({
		signal: owner.signal,

		use(_, bind) {
			rebind = bind;
			bind({ signal: binding.signal, plugin: { credentials } });
		},

		app: {
			state: { subscribe() {} },
			log: { report: assert.fail },
			http: {
				async json(_url, schema, { signal }) {
					reads++;
					started.resolve(signal);
					await gate.promise;
					return schema.parse({ revision: 1, connections: [saved], tags: [] });
				},
			},
		},
	});
	const api = client.service;
	assert.equal('save' in api, false);
	const one = api.refresh(first.signal);
	const two = api.refresh(second.signal);
	const active = await started.promise;
	first.abort();
	await assert.rejects(one, { name: 'AbortError' });
	assert.equal(active.aborted, false);
	gate.resolve();
	await two;
	assert.equal(reads, 1);

	const current = () => api.catalog.value.connections[0];

	assert.deepEqual(current(), {
		id,
		type: 'ssh',
		name: input.name,
		host: input.host,
		port: 22,
		tags: ['A'],
		updatedAt: 11,
		credentialTarget: null,
	});
	credentials.loaded.value = true;
	assert.equal(current().credentialTarget, id);
	credentials.items.value = [credential];
	assert.equal(current().credentialTarget, null);
	credentials.items.value = [];
	assert.equal(current().credentialTarget, id);
	binding.abort();
	assert.equal(current().credentialTarget, null);
	const replacement = { loaded: ref(true), items: shallowRef([]) };
	rebind({ signal: owner.signal, plugin: { credentials: replacement } });
	credentials.items.value = [credential];
	assert.equal(current().credentialTarget, id);
	replacement.items.value = [credential];
	assert.equal(current().credentialTarget, null);
	assert.throws(() => current().tags.push('mutation'), TypeError);
	owner.abort();
	await assert.rejects(api.refresh(), { name: 'AbortError' });
});

test('quick creation publishes one connection, never a separate login, and does not replay an uncertain write', async () => {
	const reports = [];
	const sent = [];
	const owner = new AbortController();
	let response = 'ok';
	const inlineCredential = { type: 'password', name: 'fixture', username: 'test', password: 'fixture-only' };
	const service = new ConnectionsClient({
		signal: owner.signal,

		use() {},

		app: {
			tasks: { run: (fn) => fn(owner.signal) },
			state: { subscribe() {} },
			log: { report: ({ code }) => reports.push(code) },
			http: {
				async json(url, schema, options) {
					if (url === '/catalog') return schema.parse({ connections: [saved], tags: [], revision: 1 });
					assert.equal(url, '/connections');
					const body = JSON.parse(options.body);
					sent.push(body.requestId);
					assert.deepEqual(body.inlineCredential, inlineCredential);
					assert.equal(body.connection.credentialId, null);
					if (response === 'pending') throw new PluginHttpError(503, 'CONNECTIONS_SAVE_PENDING');
					if (response === 'offline') throw new TypeError('offline');
					if (response === 'conflict') throw new PluginHttpError(409, 'CONNECTIONS_EDIT_CHANGED');
					return schema.parse(saved);
				},
			},
		},
	}).service;
	await assert.rejects(service.create({ ...input, credentialId: auth }, { inlineCredential }), {
		code: 'CONNECTIONS_INVALID_REQUEST',
	});
	await assert.rejects(
		service.create({ ...input, type: 'rdp' }, { inlineCredential: { ...inlineCredential, type: 'privateKey' } }),
		{ code: 'CONNECTIONS_INVALID_REQUEST' },
	);
	assert.equal(sent.length, 0);
	const confirmed = await service.create(input, { inlineCredential });
	assert.equal(confirmed.id, id);
	assert.equal(confirmed.credentialTarget, null);
	assert.equal('credentialId' in confirmed, false);
	assert.equal('route' in confirmed, false);
	response = 'conflict';
	await assert.rejects(service.create(input, { inlineCredential }), { code: 'CONNECTIONS_EDIT_CHANGED' });
	response = 'offline';
	assert.equal(await service.create(input, { inlineCredential }), undefined);
	assert.equal(reports.at(-1), 'CONNECTIONS_INLINE_CREDENTIAL_UNCERTAIN');
	response = 'pending';
	assert.equal(await service.create(input, { inlineCredential }), undefined);
	assert.equal(reports.at(-1), 'CONNECTIONS_SAVE_PENDING');
	assert.equal(sent.length, 4);
	assert.ok(sent.every(Boolean));
});

test('a module-owned read survives the last caller, stops at plugin disposal and cannot publish later', async () => {
	const owner = new AbortController();
	const caller = new AbortController();
	const gate = Promise.withResolvers();
	const started = Promise.withResolvers();
	const client = new ConnectionsClient({
		signal: owner.signal,

		use() {},

		app: {
			log: { report: assert.fail },
			state: { subscribe() {} },
			http: {
				async json(path, schema, { signal }) {
					started.resolve(signal);
					await gate.promise;
					return schema.parse({ connections: [saved], tags: [], revision: 1 });
				},
			},
		},
	});
	const waiting = client.service.refresh(caller.signal);
	const active = await started.promise;
	caller.abort();
	await assert.rejects(waiting, { name: 'AbortError' });
	assert.equal(active.aborted, false);
	const rejoined = client.service.refresh();
	owner.abort();
	assert.ok(active.aborted);
	gate.resolve();
	await assert.rejects(rejoined, { name: 'AbortError' });
	assert.equal(client.service.loaded.value, false);
	assert.deepEqual(client.service.catalog.value.connections, []);
});

test('an explicit retry cannot run after its owner was disposed', async () => {
	const owner = new AbortController();
	let retry;
	let calls = 0;
	const client = new ConnectionsClient({
		signal: owner.signal,

		use() {},

		app: {
			log: {
				report: (event) => {
					retry = event.retry;
				},
			},
		},
	});
	client.refresh = async () => {
		if (++calls === 1) throw new Error('temporary');
	};
	await client.reload(owner.signal);
	await retry.run();
	owner.abort();
	await retry.run();
	assert.equal(calls, 2);
});
