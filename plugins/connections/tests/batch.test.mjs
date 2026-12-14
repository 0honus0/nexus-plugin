import assert from 'node:assert/strict';
import test from 'node:test';
import { PluginHttpError } from 'nexus-terminal/browser';
import { editProfiles, exportProfiles, importProfiles, InvalidProfile } from '../src/browser/connection-batch.ts';
import { ConnectionsClient } from '../src/browser/connections-client-api.ts';

const key = { id: crypto.randomUUID(), type: 'privateKey', name: 'key', username: 'private-user' };
const password = { id: crypto.randomUUID(), type: 'password', name: 'credential', username: 'private-account' };
const basic = { name: 'North', host: 'fixture.invalid', type: 'ssh', port: 22, tags: ['A', 'B'] };
const jump = {
	...basic,
	id: crypto.randomUUID(),
	createdAt: 1,
	updatedAt: 10,
	credentialId: key.id,
	username: 'private-user',
	domain: '',
	notes: 'private-notes',
};
const target = { ...jump, id: crypto.randomUUID(), name: 'Target', route: { kind: 'jump', connectionIds: [jump.id] } };
const proxy = {
	...jump,
	id: crypto.randomUUID(),
	name: 'Proxy',
	route: { kind: 'proxy', host: 'gateway.invalid', port: 1080, protocol: 'socks5', credentialId: password.id },
};
const desktop = {
	...jump,
	id: crypto.randomUUID(),
	name: 'Desktop',
	type: 'rdp',
	port: 3389,
	credentialId: password.id,
	domain: 'private-domain',
};
const vnc = {
	...jump,
	id: crypto.randomUUID(),
	name: 'Display',
	type: 'vnc',
	port: 5900,
	username: '',
	credentialId: null,
};
const profiles = [target, proxy, jump, desktop, vnc];

test('portable profiles preserve routes but omit local references, notes, identities and unknown fields', () => {
	const text = exportProfiles([{ ...target, secret: 'private-token' }, proxy, jump, desktop, vnc]);
	for (const token of [
		'private-',
		key.id,
		password.id,
		...profiles.map((item) => item.id),
		'credentialId',
		'notes',
		'domain',
		'username',
		'updatedAt',
		'createdAt',
	])
		assert.equal(text.includes(token), false);
	assert.deepEqual(JSON.parse(text)[0].route, { kind: 'jump', rows: [3] });
	const result = importProfiles(text);
	assert.deepEqual(result[0].jumps, [3]);
	assert.equal(result[1].input.route.credentialId, null);
	assert.deepEqual(
		result.map(({ input }) => input.type),
		['ssh', 'ssh', 'ssh', 'rdp', 'vnc'],
	);
	assert.ok(result.every(({ input }) => !input.credentialId && !input.username && !input.notes));
	assert.throws(() => exportProfiles([target]), /CONNECTIONS_BATCH_INCLUDE_JUMPS/);
});

test('invalid files and references are rejected in full before any write', () => {
	for (const text of ['', '1', '[]', '{}', '['])
		assert.throws(() => importProfiles(text), /CONNECTIONS_BATCH_INVALID_FILE/);
	for (const fields of [
		{ host: 'server.invalid:22' },
		{ host: 'bad\u0000host' },
		{ port: 0 },
		{ port: 3.5 },
		{ credentialId: key.id },
		{ password: 'invalid' },
		{ id: jump.id },
		{ notes: 'unexpected' },
		{ route: { ...proxy.route } },
		{ route: { kind: 'jump', rows: [2] } },
		{ route: { kind: 'jump', rows: [1, 1] } },
		{ route: { kind: 'jump', rows: [3] } },
		{ type: 'rdp', route: { kind: 'jump', rows: [1] } },
	]) {
		assert.throws(
			() => importProfiles(JSON.stringify([basic, { ...basic, ...fields }])),
			(error) => error instanceof InvalidProfile && error.row === 2,
		);
	}
	for (const invalid of [
		{ ...basic, type: 'vnc' },
		{ ...basic, route: { kind: 'proxy', host: 'gateway.invalid', protocol: 'http-connect', port: 8080 } },
	]) {
		assert.throws(
			() => importProfiles(JSON.stringify([invalid, { ...basic, route: { kind: 'jump', rows: [1] } }])),
			InvalidProfile,
		);
	}
});

test('batch edits retain unselected fields and check protocol, tag and reference constraints', () => {
	const edit = (items, field, value) =>
		editProfiles(items, field, value, [key, password], profiles).map((item) => item.input);

	assert.deepEqual(edit([jump], 'addTag', 'Ａ')[0].tags, ['A', 'B']);
	assert.deepEqual(edit([jump], 'addTag', ' C ')[0].tags, ['A', 'B', 'C']);
	assert.deepEqual(edit([jump], 'tags', 'New\nSecond')[0].tags, ['New', 'Second']);
	assert.deepEqual(edit([jump], 'tags', '')[0].tags, []);
	assert.equal(edit([jump], 'notes', '')[0].notes, '');
	assert.equal(edit([desktop], 'domain', 'custom')[0].domain, 'custom');
	assert.equal(edit([{ ...jump, credentialId: null }], 'username', 'login')[0].username, 'login');
	assert.deepEqual(edit([target], 'port', '2200')[0].route, target.route);
	assert.equal(edit([target], 'port', '2200')[0].port, 2200);
	assert.equal(edit([target], 'route', 'direct')[0].route, undefined);
	assert.deepEqual(edit([target], 'route', proxy.id)[0].route, proxy.route);
	assert.equal(edit([target], 'credential', 'none')[0].credentialId, null);
	assert.equal(edit([desktop, vnc], 'credential', password.id)[1].credentialId, password.id);
	assert.equal(edit([jump], 'credential', password.id)[0].username, '');
	for (const [item, field, value] of [
		[jump, 'username', 'other'],
		[vnc, 'username', 'bad'],
		[jump, 'port', '-1'],
		[jump, 'domain', 'bad'],
		[desktop, 'credential', key.id],
		[jump, 'route', proxy.id],
		[target, 'credential', 'missing'],
		[jump, 'tags', 'x'.repeat(41)],
	]) {
		assert.throws(() => edit([item], field, value), InvalidProfile);
	}
	assert.deepEqual(jump.tags, ['A', 'B']);
	assert.equal(target.port, 22);
});

function fixture(initial = [], failAt = 0) {
	const owner = new AbortController();
	const view = new AbortController();
	const operation = new AbortController();
	const saved = [];
	const reported = [];
	const writes = [];
	const catalog = [...initial];
	const client = new ConnectionsClient({
		signal: owner.signal,

		use() {},

		app: {
			state: { subscribe() {} },
			tasks: { run: (fn, { signal }) => fn(signal) },
			log: { report: (message) => reported.push(message) },
			http: {
				async json(path, schema, options) {
					if (path === '/catalog') return schema.parse({ connections: catalog, tags: [], revision: 1 });
					assert.ok(path === '/connections' || path.startsWith('/connections/'));
					assert.notEqual(path, '/connections/test');
					const body = JSON.parse(options.body);
					writes.push(body);
					assert.equal('batch' in body, false);
					assert.equal('inlineCredential' in body, false);
					if (writes.length === failAt) throw new PluginHttpError(409, 'CONNECTIONS_EDIT_CHANGED');
					const id = body.requestId ?? path.split('/').at(-1);
					const row = { ...body.connection, id, createdAt: 1, updatedAt: 200 + writes.length };
					const index = catalog.findIndex((existing) => existing.id === id);
					if (index < 0) catalog.push(row);
					else catalog[index] = row;
					return schema.parse(row);
				},
			},
		},
	});
	return { owner, view, operation, saved, reported, writes, catalog, client };
}

test('import creates distinct rows and links only the newly confirmed direct SSH rows', async () => {
	const { client, view, operation, saved, writes, reported } = fixture();
	await client.saveBatch(
		importProfiles(exportProfiles([target, jump, proxy, jump])),
		view,
		operation.signal,
		(index) => saved.push(index),
	);
	assert.deepEqual(saved, [1, 2, 3, 0]);
	assert.deepEqual(writes[3].connection.route.connectionIds, [writes[2].requestId]);
	assert.equal(new Set(writes.map((body) => body.requestId)).size, 4);
	assert.equal(reported.length, 1);
	assert.equal(reported[0].code, 'CONNECTIONS_BATCH_SAVED');
	assert.equal(reported[0].params.count, 4);
});

test('a stale snapshot prevents writes and confirmed rows are not replayed on a later conflict', async () => {
	const rows = editProfiles(profiles, 'notes', 'changed', [], profiles);
	const stale = fixture([...profiles.slice(0, -1), { ...vnc, updatedAt: 22 }]);
	await assert.rejects(
		stale.client.saveBatch(rows, stale.view, stale.operation.signal, assert.fail),
		/CONNECTIONS_EDIT_CHANGED/,
	);
	assert.equal(stale.writes.length, 0);
	const partial = fixture(profiles, 2);
	await assert.rejects(
		partial.client.saveBatch(rows, partial.view, partial.operation.signal, (index) => partial.saved.push(index)),
		{ code: 'CONNECTIONS_EDIT_CHANGED' },
	);
	assert.deepEqual(partial.saved, [0]);
	assert.deepEqual(
		partial.writes.map((body) => body.expectedUpdatedAt),
		[10, 10],
	);
	assert.equal(partial.reported.length, 0);
	assert.equal(partial.catalog[0].notes, 'changed');
	assert.equal(partial.catalog[1].notes, 'private-notes');
});

test('canceling a view, operation or plugin prevents the next batch write', async () => {
	for (const scope of ['view', 'operation', 'owner']) {
		const f = fixture();
		await assert.rejects(
			f.client.saveBatch(importProfiles(exportProfiles([jump, vnc])), f.view, f.operation.signal, () =>
				f[scope].abort(),
			),
			{ name: 'AbortError' },
		);
		assert.equal(f.writes.length, 1);
		assert.equal(f.reported.length, 0);
	}
});
