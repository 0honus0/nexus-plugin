import { z } from 'zod';

export const TerminalDirectorySchema = z.strictObject({
	path: z
		.string()
		.min(1)
		.max(4096)
		.refine((value) => !value.includes('\0')),
});
