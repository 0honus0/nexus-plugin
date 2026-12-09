import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { BackupDeclaration, PluginDatabaseApi, PluginModuleApi } from 'nexus-terminal/node';
import type { Connection, ConnectionCatalog, ConnectionInput, ConnectionType } from '../shared/connection-types.js';
import type { SshRoute } from '../shared/ssh-route-types.js';
import { ConnectionError } from './connections-errors.js';

export interface HostKeyAcceptance {
	readonly hop: Pick<Connection, 'id' | 'host' | 'port'>;
	readonly observed: string;
	readonly previous: string | undefined;
}

const hostKeyTables = { jump: 'connection_ssh_host_keys', target: 'connection_ssh_target_keys' } as const;

type ProxyRoute = Extract<SshRoute, { kind: 'proxy' }>;

interface ConnectionRow {
	id: string;
	name: string;
	type: ConnectionType;
	host: string;
	port: number;
	credential_id: string | null;
	username: string;
	domain: string;
	notes: string;
	created_at: number;
	updated_at: number;
}

type ConnectionTables = {
	connections: ConnectionRow;
	tags: { id: string; name: string; normalized: string };
	connection_tags: { connection_id: string; tag_id: string };
	connection_proxies: {
		connection_id: string;
		protocol: ProxyRoute['protocol'];
		host: string;
		port: number;
		credential_id: string | null;
	};
	connection_jump_hosts: { connection_id: string; position: number; jump_id: string };
	connection_ssh_host_keys: { connection_id: string; host: string; port: number; fingerprint: string };
	connection_ssh_target_keys: { connection_id: string; host: string; port: number; fingerprint: string };
};

export const migrations: NonNullable<PluginModuleApi['migrations']> = {
	async getMigrations() {
		return {
			'001_connections': {
				async up(db) {
					await db.schema
						.createTable('connections')
						.addColumn('id', 'text', (column) => column.primaryKey())
						.addColumn('name', 'text', (column) => column.notNull())
						.addColumn('type', 'text', (column) => column.notNull())
						.addColumn('host', 'text', (column) => column.notNull())
						.addColumn('port', 'integer', (column) => column.notNull())
						.addColumn('credential_id', 'text')
						.addColumn('username', 'text', (column) => column.notNull())
						.addColumn('domain', 'text', (column) => column.notNull())
						.addColumn('notes', 'text', (column) => column.notNull())
						.addColumn('created_at', 'integer', (column) => column.notNull())
						.addColumn('updated_at', 'integer', (column) => column.notNull())
						.execute();

					await db.schema
						.createTable('tags')
						.addColumn('id', 'text', (column) => column.primaryKey())
						.addColumn('name', 'text', (column) => column.notNull())
						.addColumn('normalized', 'text', (column) => column.notNull().unique())
						.execute();

					await db.schema
						.createTable('connection_tags')
						.addColumn('connection_id', 'text', (column) => column.notNull().references('connections.id'))
						.addColumn('tag_id', 'text', (column) => column.notNull().references('tags.id'))
						.addPrimaryKeyConstraint('connection_tags_pk', ['connection_id', 'tag_id'])
						.execute();

					await db.schema.createIndex('connection_tags_tag').on('connection_tags').column('tag_id').execute();

					await db.schema
						.createTable('connection_proxies')
						.addColumn('connection_id', 'text', (column) =>
							column.primaryKey().references('connections.id').onDelete('cascade'),
						)
						.addColumn('protocol', 'text', (column) => column.notNull())
						.addColumn('host', 'text', (column) => column.notNull())
						.addColumn('port', 'integer', (column) => column.notNull())
						.addColumn('credential_id', 'text')
						.execute();

					await db.schema
						.createTable('connection_jump_hosts')
						.addColumn('connection_id', 'text', (column) =>
							column.notNull().references('connections.id').onDelete('cascade'),
						)
						.addColumn('position', 'integer', (column) => column.notNull())
						.addColumn('jump_id', 'text', (column) => column.notNull().references('connections.id'))
						.addPrimaryKeyConstraint('connection_jump_hosts_pk', ['connection_id', 'position'])
						.execute();
					await db.schema
						.createIndex('connection_jump_hosts_jump_id')
						.on('connection_jump_hosts')
						.column('jump_id')
						.execute();

					for (const table of Object.values(hostKeyTables))
						await db.schema
							.createTable(table)
							.addColumn('connection_id', 'text', (column) =>
								column.primaryKey().references('connections.id').onDelete('cascade'),
							)
							.addColumn('host', 'text', (column) => column.notNull())
							.addColumn('port', 'integer', (column) => column.notNull())
							.addColumn('fingerprint', 'text', (column) => column.notNull())
							.execute();
				},
			},
		};
	},
};

export const backup = [
	{
		table: 'connections',
		version: 1,
		keys: ['id'],
		fields: {
			id: 'plain',
			name: 'plain',
			type: 'plain',
			host: 'plain',
			port: 'plain',
			credential_id: 'plain',
			username: 'plain',
			domain: 'plain',
			notes: 'plain',
			created_at: 'plain',
			updated_at: 'plain',
		},
	},
	{
		table: 'tags',
		version: 1,
		keys: ['id'],
		fields: { id: 'plain', name: 'plain', normalized: 'plain' },
	},
	{
		table: 'connection_tags',
		version: 1,
		keys: ['connection_id', 'tag_id'],
		fields: { connection_id: 'plain', tag_id: 'plain' },
	},
	{
		table: 'connection_proxies',
		version: 1,
		keys: ['connection_id'],
		fields: { connection_id: 'plain', protocol: 'plain', host: 'plain', port: 'plain', credential_id: 'plain' },
	},
	{
		table: 'connection_jump_hosts',
		version: 1,
		keys: ['connection_id', 'position'],
		fields: { connection_id: 'plain', position: 'plain', jump_id: 'plain' },
	},
	...Object.values(hostKeyTables).map((table): BackupDeclaration[number] => ({
		table,
		version: 1,
		keys: ['connection_id'],
		fields: { connection_id: 'plain', host: 'plain', port: 'plain', fingerprint: 'plain' },
	})),
] satisfies BackupDeclaration;

const fields = [
	'id',
	'name',
	'type',
	'host',
	'port',
	'credential_id as credentialId',
	'username',
	'domain',
	'notes',
	'created_at as createdAt',
	'updated_at as updatedAt',
] as const;

export class ConnectionsStorage {
	readonly #database: PluginDatabaseApi;

	constructor(database: PluginDatabaseApi) {
		this.#database = database;
	}

	list(): Promise<ConnectionCatalog> {
		return this.#database.withClient((db) =>
			db
				.$extendTables<ConnectionTables>()
				.transaction()
				.execute(async (transaction) => {
					const rows = await transaction
						.selectFrom('connections')
						.select(fields)
						.orderBy('name')
						.orderBy('id')
						.execute();
					const tags = await transaction.selectFrom('tags').select(['id', 'name']).orderBy('name').execute();
					const references = await transaction.selectFrom('connection_tags').selectAll().execute();
					const routes = await this.#readRoutes(transaction);
					const names = new Map(tags.map(({ id, name }) => [id, name]));
					const grouped = new Map<string, string[]>();
					const counts = new Map<string, number>();

					for (const { connection_id, tag_id } of references) {
						const name = names.get(tag_id);
						if (name === undefined) continue;
						const list = grouped.get(connection_id) ?? [];
						list.push(name);
						grouped.set(connection_id, list);
						counts.set(tag_id, (counts.get(tag_id) ?? 0) + 1);
					}

					return {
						connections: rows.map((row) => ({
							...row,
							tags: (grouped.get(row.id) ?? []).sort(),
							route: routes.get(row.id),
						})),
						tags: tags.map((tag) => ({ ...tag, count: counts.get(tag.id) ?? 0 })),
					};
				}),
		);
	}

	get(id: string): Promise<Connection | undefined> {
		return this.#database.withClient((db) =>
			db
				.$extendTables<ConnectionTables>()
				.transaction()
				.execute((transaction) => this.#read(transaction, id)),
		);
	}

	exists(id: string): Promise<boolean> {
		return this.#database.withClient(async (db) =>
			Boolean(
				await db
					.$extendTables<ConnectionTables>()
					.selectFrom('connections')
					.select('id')
					.where('id', '=', id)
					.executeTakeFirst(),
			),
		);
	}

	remove(id: string, signal: AbortSignal): Promise<boolean> {
		return this.#database.withClient((db) =>
			db
				.$extendTables<ConnectionTables>()
				.transaction()
				.execute(async (transaction) => {
					signal.throwIfAborted();
					const connection = await transaction
						.selectFrom('connections')
						.select('id')
						.where('id', '=', id)
						.executeTakeFirst();
					if (!connection) return false;
					if (await this.#isJumpHost(transaction, id)) throw new ConnectionError('CONNECTIONS_JUMP_IN_USE');
					signal.throwIfAborted();

					await transaction.deleteFrom('connection_tags').where('connection_id', '=', id).execute();
					await transaction.deleteFrom('connections').where('id', '=', id).execute();
					signal.throwIfAborted();
					return true;
				}),
		);
	}

	removeTag(id: string, signal: AbortSignal): Promise<boolean> {
		return this.#database.withClient((db) =>
			db
				.$extendTables<ConnectionTables>()
				.transaction()
				.execute(async (transaction) => {
					signal.throwIfAborted();
					const tag = await transaction
						.selectFrom('tags')
						.select('id')
						.where('id', '=', id)
						.executeTakeFirst();
					if (!tag) return false;

					const links = await transaction
						.selectFrom('connection_tags')
						.select('connection_id')
						.where('tag_id', '=', id)
						.execute();
					signal.throwIfAborted();
					if (links.length)
						await transaction
							.updateTable('connections')
							.set({ updated_at: Date.now() })
							.where(
								'id',
								'in',
								links.map(({ connection_id }) => connection_id),
							)
							.execute();

					await transaction.deleteFrom('connection_tags').where('tag_id', '=', id).execute();
					await transaction.deleteFrom('tags').where('id', '=', id).execute();
					return true;
				}),
		);
	}

	save(
		id: string,
		{ tags, credentialId, route, ...values }: ConnectionInput,
		updating: boolean,
		signal: AbortSignal,
	): Promise<Connection | undefined> {
		return this.#database.withClient((db) =>
			db
				.$extendTables<ConnectionTables>()
				.transaction()
				.execute(async (transaction) => {
					signal.throwIfAborted();
					if (
						updating &&
						(values.type !== 'ssh' || (route && route.kind !== 'direct')) &&
						(await this.#isJumpHost(transaction, id))
					)
						throw new ConnectionError('CONNECTIONS_JUMP_IN_USE');
					if (route?.kind === 'jump') {
						if (route.connectionIds.includes(id)) throw new ConnectionError('CONNECTIONS_JUMP_INVALID');
						const jumps = await transaction
							.selectFrom('connections')
							.select('id')
							.where('type', '=', 'ssh')
							.where('id', 'in', route.connectionIds)
							.execute();
						if (jumps.length !== route.connectionIds.length)
							throw new ConnectionError('CONNECTIONS_JUMP_INVALID');
						if ((await this.#readRoutes(transaction, route.connectionIds)).size)
							throw new ConnectionError('CONNECTIONS_JUMP_INVALID');
					}
					const now = Date.now();
					const value = { ...values, credential_id: credentialId, updated_at: now };

					if (updating) {
						const updated = await transaction
							.updateTable('connections')
							.set(value)
							.where('id', '=', id)
							.executeTakeFirst();
						if (!updated.numUpdatedRows) return undefined;
					} else {
						await transaction
							.insertInto('connections')
							.values({ ...value, id, created_at: now })
							.execute();
					}

					await this.#saveTags(transaction, id, tags);
					await this.#saveRoute(transaction, id, route);
					for (const table of Object.values(hostKeyTables))
						await transaction
							.deleteFrom(table)
							.where('connection_id', '=', id)
							.where((eb) =>
								eb.or([
									eb('host', '!=', values.host),
									eb('port', '!=', values.port),
									eb.val(values.type !== 'ssh'),
								]),
							)
							.execute();
					signal.throwIfAborted();

					// A failed read after a write must roll back the entire transaction.
					const row = await transaction
						.selectFrom('connections')
						.select(fields)
						.where('id', '=', id)
						.executeTakeFirstOrThrow();
					return {
						...row,
						tags: await this.#readTags(transaction, id),
						route: route?.kind === 'direct' ? undefined : route,
					};
				}),
		);
	}

	hostKey(
		connection: Pick<Connection, 'id' | 'host' | 'port'>,
		purpose: keyof typeof hostKeyTables = 'jump',
	): Promise<string | undefined> {
		return this.#database.withClient(async (db) => {
			const result = await db
				.$extendTables<ConnectionTables>()
				.selectFrom(hostKeyTables[purpose])
				.select('fingerprint')
				.where('connection_id', '=', connection.id)
				.where('host', '=', connection.host)
				.where('port', '=', connection.port)
				.executeTakeFirst();
			return result?.fingerprint;
		});
	}

	rememberHostKeys(
		entries: readonly HostKeyAcceptance[],
		signal: AbortSignal,
		purpose: keyof typeof hostKeyTables = 'jump',
	): Promise<void> {
		const table = hostKeyTables[purpose];
		return this.#database.withClient((db) =>
			db
				.$extendTables<ConnectionTables>()
				.transaction()
				.execute(async (transaction) => {
					for (const { hop, observed: fingerprint, previous } of entries) {
						const { id, host, port } = hop;
						const current = await transaction
							.selectFrom('connections')
							.select('id')
							.where('id', '=', id)
							.where('host', '=', host)
							.where('port', '=', port)
							.where('type', '=', 'ssh')
							.executeTakeFirst();
						if (!current || (purpose === 'jump' && (await this.#readRoutes(transaction, [id])).size))
							throw new ConnectionError(
								purpose === 'jump' ? 'CONNECTIONS_JUMP_INVALID' : 'CONNECTIONS_NOT_FOUND',
							);
						const key = await transaction
							.selectFrom(table)
							.select('fingerprint')
							.where('connection_id', '=', id)
							.executeTakeFirst();
						if (key?.fingerprint === fingerprint) continue;
						if (key?.fingerprint !== previous)
							throw new ConnectionError(
								purpose === 'jump' ? 'CONNECTIONS_JUMP_INVALID' : 'CONNECTIONS_INVALID_REQUEST',
							);
						signal.throwIfAborted();
						await transaction
							.insertInto(table)
							.values({ connection_id: id, host, port, fingerprint })
							.onConflict((conflict) =>
								conflict.column('connection_id').doUpdateSet({ host, port, fingerprint }),
							)
							.execute();
					}
					signal.throwIfAborted();
				}),
		);
	}

	async #isJumpHost(db: Kysely<ConnectionTables>, id: string): Promise<boolean> {
		return !!(await db
			.selectFrom('connection_jump_hosts')
			.select('connection_id')
			.where('jump_id', '=', id)
			.limit(1)
			.executeTakeFirst());
	}

	async #saveRoute(db: Kysely<ConnectionTables>, id: string, route?: SshRoute): Promise<void> {
		await db.deleteFrom('connection_proxies').where('connection_id', '=', id).execute();
		await db.deleteFrom('connection_jump_hosts').where('connection_id', '=', id).execute();
		if (route?.kind === 'proxy')
			await db
				.insertInto('connection_proxies')
				.values({
					connection_id: id,
					protocol: route.protocol,
					host: route.host,
					port: route.port,
					credential_id: route.credentialId,
				})
				.execute();
		if (route?.kind === 'jump')
			await db
				.insertInto('connection_jump_hosts')
				.values(route.connectionIds.map((jump_id, position) => ({ connection_id: id, position, jump_id })))
				.execute();
	}

	async #readRoutes(db: Kysely<ConnectionTables>, ids?: readonly string[]): Promise<Map<string, SshRoute>> {
		const proxies = await db
			.selectFrom('connection_proxies')
			.selectAll()
			.$if(ids !== undefined, (query) => query.where('connection_id', 'in', ids!))
			.execute();
		const jumps = await db
			.selectFrom('connection_jump_hosts')
			.selectAll()
			.$if(ids !== undefined, (query) => query.where('connection_id', 'in', ids!))
			.orderBy('position')
			.execute();
		const routes = new Map<string, SshRoute>();
		for (const { connection_id, credential_id, ...proxy } of proxies)
			routes.set(connection_id, { kind: 'proxy', ...proxy, credentialId: credential_id });
		for (const { connection_id, jump_id } of jumps) {
			const route = routes.get(connection_id);
			if (route?.kind === 'jump') route.connectionIds.push(jump_id);
			else routes.set(connection_id, { kind: 'jump', connectionIds: [jump_id] });
		}
		return routes;
	}

	async #saveTags(db: Kysely<ConnectionTables>, id: string, tags: string[]): Promise<void> {
		await db.deleteFrom('connection_tags').where('connection_id', '=', id).execute();
		const unique = new Map(tags.map((name) => [name.normalize('NFKC').trim().toLowerCase(), name]));
		for (const [normalized, name] of unique) {
			await db
				.insertInto('tags')
				.values({ id: randomUUID(), name, normalized })
				.onConflict((conflict) => conflict.column('normalized').doNothing())
				.execute();
			const tag = await db
				.selectFrom('tags')
				.select('id')
				.where('normalized', '=', normalized)
				.executeTakeFirstOrThrow();
			await db.insertInto('connection_tags').values({ connection_id: id, tag_id: tag.id }).execute();
		}
	}

	async #read(db: Kysely<ConnectionTables>, id: string): Promise<Connection | undefined> {
		const row = await db.selectFrom('connections').select(fields).where('id', '=', id).executeTakeFirst();
		if (!row) return undefined;
		return { ...row, tags: await this.#readTags(db, id), route: (await this.#readRoutes(db, [id])).get(id) };
	}

	async #readTags(db: Kysely<ConnectionTables>, id: string): Promise<string[]> {
		const tags = await db
			.selectFrom('connection_tags')
			.innerJoin('tags', 'tags.id', 'connection_tags.tag_id')
			.select('tags.name')
			.where('connection_tags.connection_id', '=', id)
			.orderBy('tags.name')
			.execute();
		return tags.map(({ name }) => name);
	}
}
