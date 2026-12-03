import { randomUUID } from 'node:crypto';
import type { PluginDatabaseApi, PluginModuleApi } from 'nexus-terminal/node';
import type { FavoriteInput } from '../shared/file-preferences-types.js';
import { workspacePathHistoryLimit } from '../shared/workspace-path-history-types.js';
import { WorkspaceError } from './workspace-error.js';

const pathHistory = 'path_history';

export const migrations: NonNullable<PluginModuleApi['migrations']> = {
	async getMigrations() {
		return {
			'001_initial': {
				async up(db) {
					await db.schema
						.createTable(pathHistory)
						.addColumn('path', 'text', (column) => column.primaryKey().notNull())
						.addColumn('visited_at', 'integer', (column) => column.notNull())
						.execute();
					await db.schema
						.createTable('favorites')
						.addColumn('id', 'text', (column) => column.primaryKey())
						.addColumn('version', 'integer', (column) => column.notNull())
						.addColumn('name', 'text', (column) => column.notNull())
						.addColumn('path', 'text', (column) => column.notNull())
						.addColumn('last_used_at', 'integer')
						.execute();
					await db.schema
						.createTable('preferences')
						.addColumn('id', 'text', (column) => column.primaryKey())
						.addColumn('confirm_deletion', 'integer', (column) => column.notNull())
						.execute();
					await db.insertInto('preferences').values({ id: 'file-manager', confirm_deletion: 1 }).execute();
				},
			},
		};
	},
};

export const backup: NonNullable<PluginModuleApi['backup']> = [
	{ table: pathHistory, version: 1, keys: ['path'], fields: { path: 'plain', visited_at: 'plain' } },
	{
		table: 'favorites',
		version: 1,
		keys: ['id'],
		fields: { id: 'plain', version: 'plain', name: 'plain', path: 'plain', last_used_at: 'plain' },
	},
	{ table: 'preferences', version: 1, keys: ['id'], fields: { id: 'plain', confirm_deletion: 'plain' } },
];

type Tables = {
	[pathHistory]: { path: string; visited_at: number };
	favorites: FavoriteInput & { id: string; version: number; last_used_at: number | null };
	preferences: { id: string; confirm_deletion: number };
};

export class FileManagerStorage {
	constructor(private readonly database: PluginDatabaseApi) {}

	listFavorites() {
		return this.database.withClient((client) =>
			client
				.$extendTables<Tables>()
				.selectFrom('favorites')
				.select(['id', 'version', 'name', 'path', 'last_used_at as lastUsedAt'])
				.execute(),
		);
	}

	async saveFavorite(
		value: FavoriteInput,
		previous: { id: string; version: number } | undefined,
		signal: AbortSignal,
	) {
		await this.database.withClient((client) =>
			client
				.$extendTables<Tables>()
				.transaction()
				.execute(async (transaction) => {
					signal.throwIfAborted();
					if (previous) {
						const updated = await transaction
							.updateTable('favorites')
							.set({ ...value, version: previous.version + 1 })
							.where('id', '=', previous.id)
							.where('version', '=', previous.version)
							.executeTakeFirst();
						if (!updated.numUpdatedRows) throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
					} else
						await transaction
							.insertInto('favorites')
							.values({ ...value, id: randomUUID(), version: 1, last_used_at: null })
							.execute();
					signal.throwIfAborted();
				}),
		);
	}

	async removeFavorite(id: string, version: number, signal: AbortSignal) {
		await this.database.withClient((client) =>
			client
				.$extendTables<Tables>()
				.transaction()
				.execute(async (transaction) => {
					signal.throwIfAborted();
					const deleted = await transaction
						.deleteFrom('favorites')
						.where('id', '=', id)
						.where('version', '=', version)
						.executeTakeFirst();
					if (!deleted.numDeletedRows) throw new WorkspaceError('WORKSPACE_CONFLICT', 409);
					signal.throwIfAborted();
				}),
		);
	}

	async useFavorite(id: string, signal: AbortSignal) {
		await this.database.withClient((client) =>
			client
				.$extendTables<Tables>()
				.transaction()
				.execute(async (transaction) => {
					signal.throwIfAborted();
					await transaction
						.updateTable('favorites')
						.set({ last_used_at: Date.now() })
						.where('id', '=', id)
						.execute();
					signal.throwIfAborted();
				}),
		);
	}

	async preferences() {
		const row = await this.database.withClient((client) =>
			client
				.$extendTables<Tables>()
				.selectFrom('preferences')
				.select('confirm_deletion')
				.where('id', '=', 'file-manager')
				.executeTakeFirstOrThrow(),
		);
		return { confirmDeletion: row.confirm_deletion === 1 };
	}

	async savePreferences(confirmDeletion: boolean, signal: AbortSignal) {
		await this.database.withClient((client) =>
			client
				.$extendTables<Tables>()
				.transaction()
				.execute(async (transaction) => {
					signal.throwIfAborted();
					await transaction
						.updateTable('preferences')
						.set({ confirm_deletion: Number(confirmDeletion) })
						.where('id', '=', 'file-manager')
						.executeTakeFirstOrThrow();
					signal.throwIfAborted();
				}),
		);
		return { confirmDeletion };
	}

	async listPaths(): Promise<string[]> {
		const rows = await this.database.withClient((client) =>
			client
				.$extendTables<Tables>()
				.selectFrom(pathHistory)
				.select('path')
				.orderBy('visited_at', 'desc')
				.orderBy('path')
				.limit(workspacePathHistoryLimit)
				.execute(),
		);
		return rows.map(({ path }) => path);
	}

	async recordPath(path: string): Promise<void> {
		await this.database.withClient((client) =>
			client
				.$extendTables<Tables>()
				.transaction()
				.execute(async (trx) => {
					const latest = await trx
						.selectFrom(pathHistory)
						.select('visited_at')
						.orderBy('visited_at', 'desc')
						.executeTakeFirst();
					const visitedAt = Math.max(Date.now(), (latest?.visited_at ?? 0) + 1);
					await trx
						.insertInto(pathHistory)
						.values({ path, visited_at: visitedAt })
						.onConflict((conflict) => conflict.column('path').doUpdateSet({ visited_at: visitedAt }))
						.execute();
					await trx
						.deleteFrom(pathHistory)
						.where(
							'path',
							'not in',
							trx
								.selectFrom(pathHistory)
								.select('path')
								.orderBy('visited_at', 'desc')
								.orderBy('path')
								.limit(workspacePathHistoryLimit),
						)
						.execute();
				}),
		);
	}

	async removePath(path: string): Promise<void> {
		await this.database.withClient((client) =>
			client.$extendTables<Tables>().deleteFrom(pathHistory).where('path', '=', path).execute(),
		);
	}
}
