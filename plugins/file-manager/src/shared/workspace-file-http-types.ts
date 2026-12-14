import { z } from 'zod';
import { DirectorySchema } from './workspace-file-types';

export const DirectoryPageSchema = DirectorySchema.extend({
	truncated: z.boolean(),
	cursor: z.uuid().optional(),
}).refine(({ truncated, entries, cursor }) =>
	truncated ? entries.length > 0 && cursor !== undefined : cursor === undefined,
);
