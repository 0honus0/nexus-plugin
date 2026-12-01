import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Kysely, SqliteDialect } from 'kysely';
import type { PluginDatabaseApi } from 'nexus-terminal/node';
import { Credentials } from '../../credentials/src/node/credentials-api.js';
import { migrations as credentialMigrations } from '../../credentials/src/node/credentials-storage.js';
import { Connections } from '../src/node/connections-api.js';
import { migrations as connectionMigrations } from '../src/node/connections-storage.js';
import type { ConnectionInput } from '../src/shared/connection-types.js';

interface FixtureTables {
	credentials: {
		id: string;
		name: string;
		username: string;
		type: string;
		material: Uint8Array;
		has_passphrase: number;
		created_at: number;
		updated_at: number;
	};
	credential_references: { owner: string; key: string; credential_id: string };
}

function database() {
	const storage = new DatabaseSync(':memory:');
	const client = new Kysely<FixtureTables>({
		dialect: new SqliteDialect({
			database: {
				prepare(sql) {
					const stmt = storage.prepare(sql);
					return {
						reader: stmt.columns().length > 0,

						all: (args: readonly unknown[]) => stmt.all(...(args as Parameters<typeof stmt.all>)),

						run: (args: readonly unknown[]) => stmt.run(...(args as Parameters<typeof stmt.run>)),

						iterate: (args: readonly unknown[]) =>
							stmt.iterate(...(args as Parameters<typeof stmt.iterate>)),
					};
				},

				close: () => storage.close(),
			},
		}),
	});
	return {
		client,

		api: (before?: () => void | Promise<void>) =>
			({
				withClient: async (fn) => {
					await before?.();
					return fn(client as never);
				},
			}) as PluginDatabaseApi,
	};
}

test('cancel after the credential reservation compensates both new references and retains previously saved references', async (context) => {
	const creds = database(),
		configs = database();
	context.after(() => Promise.all([creds.client.destroy(), configs.client.destroy()]));
	const scope = new AbortController();
	const request = new AbortController();
	let cancelOnWrite = false;
	for (const migration of Object.values(await credentialMigrations.getMigrations()))
		await migration.up(creds.client as never);
	for (const migration of Object.values(await connectionMigrations.getMigrations()))
		await migration.up(configs.client as never);
	const credentials = new Credentials(
		{ database: creds.api(), crypto: {} as never },
		{} as never,
		scope.signal,
		() => {},
	);
	const connections = new Connections(
		configs.api(async () => {
			if (cancelOnWrite) {
				const previous = await creds.client.selectFrom('credential_references').selectAll().execute();
				if (previous.length === 3) request.abort();
			}
		}),
		credentials,
		scope.signal,
		() => {},
		{} as never,
	);
	const older = randomUUID(),
		next = randomUUID(),
		proxy = randomUUID();
	await creds.client
		.insertInto('credentials')
		.values(
			[older, next, proxy].map((id) => ({
				id,
				name: 'Fixture',
				username: 'audit',
				type: 'password',
				material: new Uint8Array(1),
				has_passphrase: 0,
				created_at: 1,
				updated_at: 1,
			})),
		)
		.execute();
	const direct: ConnectionInput = {
		name: 'Audit fixture',
		host: 'example.test',
		type: 'ssh',
		port: 22,
		credentialId: older,
		username: '',
		domain: '',
		notes: '',
		tags: [],
	};
	const existing = await connections.create(direct);
	cancelOnWrite = true;
	await assert.rejects(
		connections.update(
			existing.id,
			{
				...direct,
				credentialId: next,
				route: {
					kind: 'proxy',
					protocol: 'http-connect',
					host: 'proxy.example.test',
					port: 8080,
					credentialId: proxy,
				},
			},
			request.signal,
		),
		{ name: 'AbortError' },
	);
	cancelOnWrite = false;
	const references = await creds.client.selectFrom('credential_references').selectAll().execute();
	assert.deepEqual(
		references.map(({ credential_id }) => credential_id),
		[older],
	);
	assert.equal((await connections.get(existing.id))?.credentialId, older);
	await credentials.remove(next);
	await credentials.remove(proxy);
	await assert.rejects(credentials.remove(older), { code: 'CREDENTIALS_IN_USE' });
});

test('HTTP catalog shares in-flight reads and sees changes from another database caller', async (context) => {
	const configs = database();
	context.after(() => configs.client.destroy());
	for (const migration of Object.values(await connectionMigrations.getMigrations()))
		await migration.up(configs.client as never);
	const id = randomUUID();
	await configs.client
		.$extendTables<{ tags: { id: string; name: string; normalized: string } }>()
		.insertInto('tags')
		.values({ id, name: 'Build', normalized: 'build' })
		.execute();
	let calls = 0;
	const delayed = Promise.withResolvers<void>();
	const service = new Connections(
		configs.api(async () => {
			calls++;
			if (calls === 1) throw new Error('temporary read failure');
			if (calls === 2) await delayed.promise;
		}),
		{} as never,
		new AbortController().signal,
		() => {},
		{} as never,
	);
	await assert.rejects(service.listWithRevision(), /temporary read failure/u);
	const first = service.listWithRevision();
	const second = service.listWithRevision();
	delayed.resolve();
	assert.deepEqual(await first, await second);
	assert.equal(calls, 2);
	await configs.client
		.$extendTables<{ tags: { id: string; name: string; normalized: string } }>()
		.updateTable('tags')
		.set({ name: 'Release', normalized: 'release' })
		.where('id', '=', id)
		.execute();
	assert.equal((await service.listWithRevision()).tags[0].name, 'Release');
	await service.removeTag(id);
	assert.deepEqual(await service.listWithRevision(), { connections: [], tags: [], revision: 1 });
	assert.equal(calls, 5);
});

test('publishes a changed catalog if pruning credential references fails after the connection commits', async (context) => {
	const configs = database();
	context.after(() => configs.client.destroy());
	for (const migration of Object.values(await connectionMigrations.getMigrations()))
		await migration.up(configs.client as never);
	const published: number[] = [];
	const service = new Connections(
		configs.api(),
		{
			assertWriteAllowed() {},

			async withReferences<T>(_owner: string, _references: unknown, save: () => Promise<T>): Promise<T> {
				await save();
				throw new Error('fixture reference cleanup failed');
			},
		} as unknown as ConstructorParameters<typeof Connections>[1],
		new AbortController().signal,
		(revision) => published.push(revision),
		{} as never,
	);
	assert.deepEqual(await service.listWithRevision(), { connections: [], tags: [], revision: 0 });
	await assert.rejects(
		service.create({
			name: 'Committed',
			host: 'example.test',
			type: 'ssh',
			port: 22,
			credentialId: null,
			username: '',
			domain: '',
			notes: '',
			tags: [],
		}),
		/fixture reference cleanup failed/u,
	);
	assert.deepEqual(published, [1]);
	const catalog = await service.listWithRevision();
	assert.equal(catalog.revision, 1);
	assert.equal(catalog.connections[0].name, 'Committed');
});

test('credential metadata changes leave encrypted material and unchanged revisions alone', async (context) => {
	const creds = database();
	context.after(() => creds.client.destroy());
	for (const migration of Object.values(await credentialMigrations.getMigrations()))
		await migration.up(creds.client as never);
	const id = randomUUID();
	const material = Uint8Array.of(2, 10, 250);
	await creds.client
		.insertInto('credentials')
		.values({
			id,
			name: 'Fixture',
			username: 'audit',
			type: 'privateKey',
			material,
			has_passphrase: 1,
			created_at: 1,
			updated_at: 1,
		})
		.execute();
	const revisions: number[] = [];
	const credentials = new Credentials(
		{ database: creds.api(), crypto: {} as never },
		{} as never,
		new AbortController().signal,
		(revision) => revisions.push(revision),
	);
	const updated = await credentials.update(id, { name: 'Renamed', type: 'privateKey' });
	assert.equal(updated.name, 'Renamed');
	assert.equal(updated.hasPassphrase, true);
	assert.deepEqual(await credentials.update(id, { name: 'Renamed' }), updated);
	assert.deepEqual(revisions, [1]);
	assert.deepEqual(
		(await creds.client.selectFrom('credentials').select('material').executeTakeFirstOrThrow()).material,
		material,
	);
	await assert.rejects(credentials.update(id, { type: 'password' }), { code: 'CREDENTIALS_INVALID_REQUEST' });
});

test('credential material stores only secret fields and resolves them with current metadata', async (context) => {
	const creds = database();
	context.after(() => creds.client.destroy());
	for (const migration of Object.values(await credentialMigrations.getMigrations()))
		await migration.up(creds.client as never);
	const payloads: unknown[] = [];
	const crypto = {
		async encrypt(clear: Uint8Array) {
			payloads.push(JSON.parse(new TextDecoder().decode(clear)));
			return {
				isErr: () => false,

				value: clear.slice(),
			};
		},

		async decrypt(material: Uint8Array) {
			return {
				isErr: () => false,

				value: material.slice(),
			};
		},
	};
	const credentials = new Credentials(
		{ database: creds.api(), crypto: crypto as never },
		{ parsePrivateKey() {} } as never,
		new AbortController().signal,
		() => {},
	);
	const passwordInput = { name: 'Fixture', username: 'owner', type: 'password', password: 'fixture' } as const;
	const password = await credentials.create(passwordInput);
	await credentials.update(password.id, { name: 'Renamed', username: 'new-owner' });
	assert.deepEqual(await credentials.resolve(password.id), {
		...passwordInput,
		name: 'Renamed',
		username: 'new-owner',
	});

	const keyInput = {
		name: 'Key fixture',
		username: 'owner',
		type: 'privateKey',
		privateKey: 'fixture key',
		passphrase: 'fixture passphrase',
	} as const;
	const key = await credentials.create(keyInput);
	assert.deepEqual(await credentials.resolve(key.id), keyInput);
	await credentials.update(key.id, { passphrase: null });
	assert.equal((await credentials.get(key.id))?.hasPassphrase, false);
	assert.deepEqual(payloads, [
		{ password: passwordInput.password },
		{ privateKey: keyInput.privateKey, passphrase: keyInput.passphrase },
		{ privateKey: keyInput.privateKey },
	]);

	await creds.client
		.updateTable('credentials')
		.set({ material: new TextEncoder().encode(JSON.stringify(passwordInput)) })
		.where('id', '=', password.id)
		.execute();
	await assert.rejects(credentials.resolve(password.id), { code: 'CREDENTIALS_OPERATION_FAILED' });
});

test(
	'rejects credential callback reentry and cancels queued writes without affecting other callers',
	{ timeout: 3000 },
	async (context) => {
		const creds = database();
		context.after(() => creds.client.destroy());
		const credentials = new Credentials(
			{ database: creds.api(), crypto: {} as never },
			{} as never,
			new AbortController().signal,
			() => {},
		);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const outer = credentials.withReferences('@fixture/first', [], async () => {
			await assert.rejects(
				credentials.withReferences('@fixture/first', [], async () => assert.fail('nested write ran')),
				{ code: 'CREDENTIALS_REENTRANT_WRITE' },
			);
			entered.resolve();
			await release.promise;
		});
		await entered.promise;
		const controller = new AbortController();
		const cancelled = credentials.withReferences(
			'@fixture/second',
			[],
			async () => assert.fail('cancelled write ran'),
			controller.signal,
		);
		const next = credentials.withReferences('@fixture/third', [], async () => 'applied');
		try {
			controller.abort();
			await assert.rejects(cancelled, { name: 'AbortError' });
		} finally {
			release.resolve();
		}
		await outer;
		assert.equal(await next, 'applied');
	},
);

test(
	'rejects a Connections write from a credential callback before a competing Connections write can deadlock it',
	{ timeout: 3000 },
	async (context) => {
		const creds = database(),
			configs = database();
		context.after(() => Promise.all([creds.client.destroy(), configs.client.destroy()]));
		for (const migration of Object.values(await credentialMigrations.getMigrations()))
			await migration.up(creds.client as never);
		for (const migration of Object.values(await connectionMigrations.getMigrations()))
			await migration.up(configs.client as never);
		const signal = new AbortController().signal;
		const credentials = new Credentials(
			{ database: creds.api(), crypto: {} as never },
			{} as never,
			signal,
			() => {},
		);
		const connections = new Connections(configs.api(), credentials, signal, () => {}, {} as never);
		const entered = Promise.withResolvers<void>();
		const waitingForCredentials = Promise.withResolvers<void>();
		const attemptNestedWrite = Promise.withResolvers<void>();
		const withReferences = credentials.withReferences.bind(credentials);
		context.mock.method(credentials, 'withReferences', (...args: Parameters<typeof withReferences>) => {
			const write = withReferences(...args);
			if (args[0] === '@nexus-terminal/connections') waitingForCredentials.resolve();
			return write;
		});
		const input: ConnectionInput = {
			name: 'Fixture',
			host: 'fixture.test',
			type: 'ssh',
			port: 22,
			credentialId: null,
			username: '',
			domain: '',
			notes: '',
			tags: [],
		};
		const outer = assert.rejects(
			credentials.withReferences('@fixture/first', [], async () => {
				entered.resolve();
				await attemptNestedWrite.promise;
				await connections.create({ ...input, name: 'Nested' });
			}),
			{ code: 'CREDENTIALS_REENTRANT_WRITE' },
		);
		await entered.promise;
		const independent = connections.create(input);
		await waitingForCredentials.promise;
		const controller = new AbortController();
		const cancelled = connections.create({ ...input, name: 'Cancelled' }, controller.signal);
		try {
			controller.abort();
			await assert.rejects(cancelled, { name: 'AbortError' });
		} finally {
			attemptNestedWrite.resolve();
		}
		await outer;
		const applied = await independent;
		assert.deepEqual((await connections.list()).connections, [applied]);
	},
);
