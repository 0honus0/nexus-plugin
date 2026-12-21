import { z } from 'zod';
import { RemotePathSchema } from './workspace-file-types.js';

export const FavoriteInputSchema = z.strictObject({ name: z.string().trim().min(1).max(120), path: RemotePathSchema });

export const FavoriteSchema = FavoriteInputSchema.extend({
	id: z.uuid(),
	version: z.number().int().positive(),
	lastUsedAt: z.number().nullable(),
});

export const FilePreferencesSchema = z.strictObject({ confirmDeletion: z.boolean() });

const ToolbarIds = z
	.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/))
	.max(64)
	.refine((ids) => new Set(ids).size === ids.length);

export const ToolbarLayoutSchema = z.strictObject({ order: ToolbarIds, hidden: ToolbarIds });

export type ToolbarLayout = z.infer<typeof ToolbarLayoutSchema>;

export const FileFavoritesSchema = z.strictObject({ items: z.array(FavoriteSchema) });

export type Favorite = z.output<typeof FavoriteSchema>;

export type FavoriteInput = z.output<typeof FavoriteInputSchema>;
