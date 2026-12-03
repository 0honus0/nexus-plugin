import { DatabaseSync } from 'node:sqlite';
import { Kysely, SqliteDialect } from 'kysely';
import type { PluginDatabaseApi } from 'nexus-terminal/node';
import { expect, it } from 'vitest';
import { migrations, PasskeyStorage } from '../src/node/passkey-storage.js';

it('checks zero counters without rewriting SQLite and keeps the credential unchanged when renaming', async () => {
	const db = new DatabaseSync(':memory:');
	const client = new Kysely({
		dialect: new SqliteDialect({
			database: {
				prepare(sql) {
					const stmt = db.prepare(sql);
					return {
						reader: stmt.columns().length > 0,

						all: (args: readonly unknown[]) => stmt.all(...(args as Parameters<typeof stmt.all>)),

						run: (args: readonly unknown[]) => stmt.run(...(args as Parameters<typeof stmt.run>)),

						iterate: (args: readonly unknown[]) =>
							stmt.iterate(...(args as Parameters<typeof stmt.iterate>)),
					};
				},

				close: () => db.close(),
			},
		}),
	});
	try {
		for (const migration of Object.values(await migrations.getMigrations())) await migration.up(client);
		const storage = new PasskeyStorage({ withClient: async (operation) => operation(client) } as PluginDatabaseApi);
		const signal = new AbortController().signal;
		await storage.create(
			{
				id: 'fixture',
				name: 'Fixture',
				public_key: new Uint8Array(32),
				user_handle: 'fixture-owner',
				origin: 'https://nexus.example',
				counter: 0,
				created_at: 1,
			},
			signal,
		);

		const writes = () => db.prepare('select total_changes() as changes').get()?.changes;

		expect(writes()).toBe(1);
		for (let index = 0; index < 20; index++)
			expect(await storage.advanceCounter('fixture', 0, 0, signal)).toBe(true);
		expect(writes()).toBe(1);
		expect(await storage.advanceCounter('fixture', 0, 1, signal)).toBe(true);
		expect(writes()).toBe(2);
		expect(await storage.advanceCounter('fixture', 0, 0, signal)).toBe(false);
		const credential = await storage.credential('fixture', 'https://nexus.example');
		await expect(storage.rename('fixture', 'Cancelled', AbortSignal.abort())).rejects.toMatchObject({
			name: 'AbortError',
		});
		expect(writes()).toBe(2);
		expect(await storage.rename('fixture', 'Laptop key', signal)).toEqual({
			id: 'fixture',
			name: 'Laptop key',
			origin: 'https://nexus.example',
			createdAt: 1,
		});
		expect(await storage.credential('fixture', 'https://nexus.example')).toEqual(credential);
		expect(await storage.remove('fixture', signal)).toBe(true);
		expect(await storage.advanceCounter('fixture', 0, 0, signal)).toBe(false);
		expect(await storage.rename('fixture', 'Removed', signal)).toBeUndefined();
	} finally {
		await client.destroy();
	}
});
