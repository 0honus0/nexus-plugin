import { z } from 'zod';
import { DirectorySchema } from './workspace-file-types';

export const DirectoryPageSchema = DirectorySchema.extend({ truncated: z.boolean() }).refine(
	({ truncated, entries }) => !truncated || entries.length > 0,
);
