import { z } from 'zod';
import { RemotePathSchema } from './workspace-file-types';
import { SendMethodSchema } from './workspace-transfer-types';

export const workspaceFileBatchLimit = 256;

export const FileTransferSchema = z.strictObject({
	sourceSessionId: z.uuid(),
	paths: z.array(RemotePathSchema).min(1).max(workspaceFileBatchLimit),
	destination: RemotePathSchema,
	move: z.boolean().default(false),
	overwrite: z.boolean().default(false),
});

export type FileTransfer = z.infer<typeof FileTransferSchema>;

export const SendFilesSchema = FileTransferSchema.pick({ paths: true, destination: true }).extend({
	batchId: z.uuid(),
	targets: z
		.array(z.uuid())
		.min(1)
		.max(128)
		.refine((items) => new Set(items).size === items.length),
	method: SendMethodSchema.default('auto'),
});

export type SendFiles = z.infer<typeof SendFilesSchema>;

export const FilePermissionsSchema = z.strictObject({
	paths: z.array(RemotePathSchema).min(1).max(workspaceFileBatchLimit),
	mode: z.number().int().min(0).max(0o7777),
});

export const FileRemoveSchema = z.strictObject({
	paths: z.array(RemotePathSchema).min(1).max(workspaceFileBatchLimit),
});

export const TerminalDirectorySchema = z.strictObject({ path: RemotePathSchema });

export const FileClipboardSchema = z.object({
	generation: z.uuid(),
	sourceSessionId: z.uuid(),
	paths: z.array(RemotePathSchema).min(1),
	operation: z.enum(['copy', 'cut']),
});

export type FileClipboard = z.infer<typeof FileClipboardSchema>;
