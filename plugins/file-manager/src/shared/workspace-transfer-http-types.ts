import { FilePathQuerySchema } from './workspace-file-http-types';
import { RemotePathSchema } from './workspace-file-types';
import { FileHostConfirmationSchema } from './file-session-types.js';
import { z } from 'zod';

export const TransferRetrySchema = z.strictObject({
	overwrite: z.boolean().default(false),
	fingerprint: FileHostConfirmationSchema.shape.fingerprint.optional(),
});

export const TransferCancelSchema = z.strictObject({ ids: z.array(z.uuid()).min(1) });

/** Transfer bodies remain raw binary. Query metadata cannot declare filesystem authority. */
export const FileUploadQuerySchema = FilePathQuerySchema.extend({
	overwrite: z.enum(['true', 'false']).default('false'),
	conflict: z.literal('prompt').optional(),
	taskId: z.uuid().optional(),
	batchId: z.uuid().optional(),
	size: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
	expectedHash: z
		.string()
		.regex(/^[a-f0-9]{64}$/u)
		.optional(),
});

export const FileDownloadQuerySchema = FilePathQuerySchema.extend({ download: z.literal('true').optional() });

export const FileUploadHeadersSchema = z.object({
	'content-length': z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});

export function isArchivePathComponent(name: string): boolean {
	return !!name && !/[\\/:\0]/u.test(name) && !/^[. ]+$/u.test(name);
}

const TreePathSchema = z
	.string()
	.max(4096)
	.refine((path) => path.split('/').every(isArchivePathComponent));

export const FolderUploadManifestSchema = z.strictObject({
	entries: z
		.array(
			z.discriminatedUnion('kind', [
				z.strictObject({ kind: z.literal('directory'), path: TreePathSchema }),
				z.strictObject({
					kind: z.literal('file'),
					path: TreePathSchema,
					size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
					overwrite: z.literal(true).optional(),
				}),
			]),
		)
		.min(1),
});

export const FolderUploadQuerySchema = z.object({ directory: RemotePathSchema, taskId: z.uuid().optional() });

export const FolderUploadPreflightSchema = z.strictObject({
	directory: RemotePathSchema,
	manifest: FolderUploadManifestSchema,
});

export const FolderUploadConflictsSchema = z.strictObject({ conflicts: z.array(TreePathSchema) });

export const ArchiveDownloadSelectionSchema = z.strictObject({
	paths: z.array(RemotePathSchema).min(1),
});

export const ArchiveDownloadTicketSchema = z.strictObject({ ticket: z.uuid(), name: z.string().min(1) });
