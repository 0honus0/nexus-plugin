import type { CredentialReference } from './credentials-contract.js';
import { randomUUID } from 'node:crypto';
import type { BackupDeclaration, PluginDatabaseApi, PluginModuleApi } from 'nexus-terminal/node';
import type { Credential } from '../shared/credentials-types.js';

const table = 'credentials';

const references = 'credential_references';

export const materialContext = 'credentials/material';

interface CredentialRow {
	id: string;
	name: string;
	username: string;
	type: 'password' | 'privateKey';
	material: Uint8Array;
	has_passphrase: number;
	created_at: number;
	updated_at: number;
}

type CredentialTables = {
	[table]: CredentialRow;
	[references]: { owner: string; key: string; credential_id: string };
};

export const migrations: NonNullable<PluginModuleApi['migrations']> = {
	async getMigrations() {
		return {
			'001_credentials': {
				async up(db) {
					await db.schema
						.createTable(table)
						.addColumn('id', 'text', (column) => column.primaryKey())
						.addColumn('name', 'text', (column) => column.notNull())
						.addColumn('username', 'text', (column) => column.notNull())
						.addColumn('type', 'text', (column) => column.notNull())
						.addColumn('material', 'blob', (column) => column.notNull())
						.addColumn('has_passphrase', 'integer', (column) => column.notNull())
						.addColumn('created_at', 'integer', (column) => column.notNull())
						.addColumn('updated_at', 'integer', (column) => column.notNull())
						.execute();

					await db.schema
						.createTable(references)
						.addColumn('owner', 'text', (column) => column.notNull())
						.addColumn('key', 'text', (column) => column.notNull())
						.addColumn('credential_id', 'text', (column) => column.notNull())
						.addPrimaryKeyConstraint('credential_reference_pk', ['owner', 'key', 'credential_id'])
						.execute();

					await db.schema
						.createIndex('credential_reference_lookup')
						.on(references)
						.column('credential_id')
						.execute();
				},
			},
		};
	},
};

export const backup = [
	{
		table,
		version: 1,
		keys: ['id'],
		fields: {
			id: 'plain',
			name: 'plain',
			username: 'plain',
			type: 'plain',
			has_passphrase: 'plain',
			created_at: 'plain',
			updated_at: 'plain',
			material: { secret: materialContext },
		},
	},
	{
		table: references,
		version: 1,
		keys: ['owner', 'key', 'credential_id'],
		fields: { owner: 'plain', key: 'plain', credential_id: 'plain' },
	},
] satisfies BackupDeclaration;

const metadata = [
	'id',
	'name',
	'username',
	'type',
	'has_passphrase as hasPassphrase',
	'created_at as createdAt',
	'updated_at as updatedAt',
] as const;

type CredentialProjection = Omit<Credential, 'hasPassphrase'> & { hasPassphrase: number };

export type StoredCredential = Pick<Credential, 'name' | 'username' | 'type' | 'hasPassphrase'> & {
	material: Uint8Array;
};

export class CredentialsStorage {
	readonly #database: PluginDatabaseApi;

	constructor(database: PluginDatabaseApi) {
		this.#database = database;
	}

	async list(): Promise<Credential[]> {
		const rows = await this.#database.withClient((db) =>
			db
				.$extendTables<CredentialTables>()
				.selectFrom(table)
				.select(metadata)
				.orderBy('name')
				.orderBy('id')
				.execute(),
		);
		return rows.map((row) => this.#readMetadata(row));
	}

	async get(id: string): Promise<Credential | undefined> {
		const row = await this.#database.withClient((db) =>
			db
				.$extendTables<CredentialTables>()
				.selectFrom(table)
				.select(metadata)
				.where('id', '=', id)
				.executeTakeFirst(),
		);
		return row && this.#readMetadata(row);
	}

	getMaterial(id: string): Promise<Pick<CredentialRow, 'material' | 'name' | 'username' | 'type'> | undefined> {
		return this.#database.withClient((db) =>
			db
				.$extendTables<CredentialTables>()
				.selectFrom(table)
				.select(['material', 'name', 'username', 'type'])
				.where('id', '=', id)
				.executeTakeFirst(),
		);
	}

	async create({ hasPassphrase, ...value }: StoredCredential): Promise<Credential> {
		const now = Date.now();
		const row = await this.#database.withClient((db) =>
			db
				.$extendTables<CredentialTables>()
				.insertInto(table)
				.values({
					...value,
					id: randomUUID(),
					has_passphrase: Number(hasPassphrase),
					created_at: now,
					updated_at: now,
				})
				.returning(metadata)
				.executeTakeFirstOrThrow(),
		);
		return this.#readMetadata(row);
	}

	async update(
		id: string,
		{ hasPassphrase, ...value }: Pick<StoredCredential, 'name' | 'username'> & Partial<StoredCredential>,
	): Promise<Credential> {
		const row = await this.#database.withClient((db) =>
			db
				.$extendTables<CredentialTables>()
				.updateTable(table)
				.set({
					...value,
					...(hasPassphrase !== undefined && { has_passphrase: Number(hasPassphrase) }),
					updated_at: Date.now(),
				})
				.where('id', '=', id)
				.returning(metadata)
				.executeTakeFirstOrThrow(),
		);
		return this.#readMetadata(row);
	}

	remove(id: string, signal: AbortSignal): Promise<'removed' | 'missing' | 'in-use'> {
		return this.#database.withClient((db) =>
			db
				.$extendTables<CredentialTables>()
				.transaction()
				.execute(async (transaction) => {
					const link = await transaction
						.selectFrom(references)
						.select('key')
						.where('credential_id', '=', id)
						.limit(1)
						.executeTakeFirst();
					if (link) return 'in-use';
					signal.throwIfAborted();
					const deleted = await transaction.deleteFrom(table).where('id', '=', id).executeTakeFirst();
					return deleted.numDeletedRows ? 'removed' : 'missing';
				}),
		);
	}

	addReferences(owner: string, entries: readonly CredentialReference[], signal: AbortSignal) {
		return this.#database.withClient((db) =>
			db
				.$extendTables<CredentialTables>()
				.transaction()
				.execute(async (transaction) => {
					const inserted: CredentialReference[] = [];
					for (const entry of entries) {
						const { credentialId } = entry;
						if (!credentialId) continue;
						const credential = await transaction
							.selectFrom(table)
							.select('id')
							.where('id', '=', credentialId)
							.executeTakeFirst();
						if (!credential) return undefined;
					}
					for (const entry of entries) {
						const { key, credentialId } = entry;
						if (!credentialId) continue;
						signal.throwIfAborted();
						const result = await transaction
							.insertInto(references)
							.values({ owner, key, credential_id: credentialId })
							.onConflict((conflict) => conflict.columns(['owner', 'key', 'credential_id']).doNothing())
							.returning('key')
							.executeTakeFirst();
						if (result) inserted.push(entry);
					}
					signal.throwIfAborted();
					return inserted;
				}),
		);
	}

	async reconcileReferences(
		owner: string,
		entries: readonly CredentialReference[],
		committed: boolean,
	): Promise<void> {
		if (!entries.length) return;
		await this.#database.withClient((db) =>
			db
				.$extendTables<CredentialTables>()
				.transaction()
				.execute(async (transaction) => {
					for (const { key, credentialId } of entries) {
						const entry = transaction
							.deleteFrom(references)
							.where('owner', '=', owner)
							.where('key', '=', key);
						await (
							credentialId ? entry.where('credential_id', committed ? '!=' : '=', credentialId) : entry
						).execute();
					}
				}),
		);
	}

	#readMetadata({ hasPassphrase, ...row }: CredentialProjection): Credential {
		return { ...row, hasPassphrase: Boolean(hasPassphrase) };
	}
}
