import type { PluginModuleApi } from 'nexus-terminal/node';

const documents = [
	'commands',
	'themes',
	'preferences',
	'background_settings',
	'background_presets',
	'background_images',
];
const layouts = 'layouts';

export const migrations: NonNullable<PluginModuleApi['migrations']> = {
	async getMigrations() {
		return {
			'001_initial': {
				async up(db) {
					await db.schema
						.createTable(layouts)
						.addColumn('profile', 'text', (c) => c.primaryKey())
						.addColumn('document', 'text', (c) => c.notNull())
						.execute();
					for (const table of documents)
						await db.schema
							.createTable(table)
							.addColumn('id', 'text', (c) => c.primaryKey())
							.addColumn('version', 'integer', (c) => c.notNull())
							.addColumn('document', 'text', (c) => c.notNull())
							.execute();
				},
			},
		};
	},
};

export const backup: NonNullable<PluginModuleApi['backup']> = [
	...documents.map((table) => ({
		table,
		version: 1,
		keys: ['id'],
		fields: { id: 'plain' as const, version: 'plain' as const, document: 'plain' as const },
	})),
	{ table: layouts, version: 1, keys: ['profile'], fields: { profile: 'plain', document: 'plain' } },
];
