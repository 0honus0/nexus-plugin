import { z } from 'zod';
import { RemotePathSchema } from './workspace-file-types';
import { SendMethodSchema } from './workspace-transfer-types';

const SelectionSchema = z.array(RemotePathSchema).min(1);

export const FileTransferSchema = z.strictObject({
	sourceSessionId: z.uuid(),
	method: SendMethodSchema.optional(),
	paths: SelectionSchema,
	destination: RemotePathSchema,
	move: z.boolean().default(false),
	overwrite: z.boolean().default(false),
});

export const SendFilesSchema = FileTransferSchema.pick({ paths: true }).extend({
	batchId: z.uuid(),
	targets: z
		.array(
			z.strictObject({
				connectionId: z.uuid(),
				destination: RemotePathSchema,
				expectedUpdatedAt: z.number().int().nonnegative(),
			}),
		)
		.min(1)
		.refine((items) => new Set(items.map(({ connectionId }) => connectionId)).size === items.length),
	method: SendMethodSchema.default('auto'),
});

export type SendFiles = z.infer<typeof SendFilesSchema>;

export const FilePermissionsSchema = z.strictObject({
	paths: SelectionSchema,
	mode: z.number().int().min(0).max(0o7777),
});

export const FileRemoveSchema = z.strictObject({
	paths: SelectionSchema,
});

export const FileClipboardSchema = z.object({
	generation: z.uuid(),
	sourceSessionId: z.uuid(),
	paths: SelectionSchema,
	operation: z.enum(['copy', 'cut']),
});

export type FileClipboard = z.infer<typeof FileClipboardSchema>;
