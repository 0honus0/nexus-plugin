import type { PluginHttpApi, PluginLogApi, PluginScopeApi } from 'nexus-terminal/node';
import { z } from 'zod';
import { FavoriteInputSchema, FileFavoritesSchema, FilePreferencesSchema } from '../shared/file-preferences-types.js';
import type { FileManagerStorage } from './file-manager-storage.js';
import { workspaceHttp } from './workspace-http-options.js';

const empty = z.strictObject({});

const favoriteId = z.strictObject({ id: z.uuid() });

const versionedId = favoriteId.extend({ version: z.coerce.number().int().positive() });

const update = FavoriteInputSchema.extend(versionedId.shape);

export function registerFilePreferencesHttp(
	http: PluginHttpApi,
	storage: FileManagerStorage,
	log: PluginLogApi,
	lifetime: PluginScopeApi,
): void {
	http.register([
		{
			method: 'get',
			path: '/preferences',
			input: empty,
			output: FilePreferencesSchema,
			status: 200,
			lifetime,

			handler: (_input: z.output<typeof empty>, signal: AbortSignal) =>
				workspaceHttp(log, signal, () => storage.preferences()),
		},
		{
			method: 'put',
			path: '/preferences',
			input: FilePreferencesSchema,
			output: FilePreferencesSchema,
			status: 200,
			lifetime,

			handler: ({ confirmDeletion }: z.output<typeof FilePreferencesSchema>, signal: AbortSignal) =>
				workspaceHttp(log, signal, () => storage.savePreferences(confirmDeletion, signal)),
		},
		{
			method: 'get',
			path: '/favorites',
			input: empty,
			output: FileFavoritesSchema,
			status: 200,
			lifetime,

			handler: (_input: z.output<typeof empty>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => ({ items: await storage.listFavorites() })),
		},
		{
			method: 'post',
			path: '/favorites',
			input: FavoriteInputSchema,
			output: FileFavoritesSchema,
			status: 200,
			lifetime,

			handler: (input: z.output<typeof FavoriteInputSchema>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					await storage.saveFavorite(input, undefined, signal);
					return { items: await storage.listFavorites() };
				}),
		},
		{
			method: 'put',
			path: '/favorites/:id',
			input: update,
			output: FileFavoritesSchema,
			status: 200,
			lifetime,

			handler: ({ id, version, ...value }: z.output<typeof update>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					await storage.saveFavorite(value, { id, version }, signal);
					return { items: await storage.listFavorites() };
				}),
		},
		{
			method: 'delete',
			path: '/favorites/:id',
			input: versionedId,
			output: FileFavoritesSchema,
			status: 200,
			lifetime,

			handler: ({ id, version }: z.output<typeof versionedId>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					await storage.removeFavorite(id, version, signal);
					return { items: await storage.listFavorites() };
				}),
		},
		{
			method: 'post',
			path: '/favorites/:id/use',
			input: favoriteId,
			output: FileFavoritesSchema,
			status: 200,
			lifetime,

			handler: ({ id }: z.output<typeof favoriteId>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					await storage.useFavorite(id, signal);
					return { items: await storage.listFavorites() };
				}),
		},
	]);
}
