import { RemotePathSchema } from './workspace-file-types';
import { z } from 'zod';

export const TransferCancelSchema = z.strictObject({ ids: z.array(z.uuid()).min(1) });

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

export const FolderUploadConflictsSchema = z.strictObject({ conflicts: z.array(TreePathSchema) });

export const ArchiveDownloadSelectionSchema = z.strictObject({
	paths: z.array(RemotePathSchema).min(1),
});

export const ArchiveDownloadTicketSchema = z.strictObject({ ticket: z.uuid(), name: z.string().min(1) });
