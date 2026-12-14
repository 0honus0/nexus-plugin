import { z } from 'zod';
import { ErrorDetailSchema } from '../../../../shared/browser/workspace/workspace-diagnostic-types.js';
import { HostConfirmationSchema } from '../../../../shared/browser/connections/ssh-host-trust.js';
import { FileSessionIdentitySchema } from './file-session-types.js';

export const TransferKindSchema = z.enum(['upload', 'download', 'copy', 'move', 'compress', 'extract']);

export const TransferStateSchema = z.enum([
	'queued',
	'preparing',
	'connecting',
	'transferring',
	'committing',
	'conflict',
	'canceling',
	'completed',
	'skipped',
	'failed',
	'canceled',
	'unknown',
]);

export const TransferMethodSchema = z.enum(['http', 'sftp', 'rsync', 'scp', 'local']);

export const SendMethodSchema = z.enum(['auto', 'rsync', 'scp', 'sftp']);

export type SendMethod = z.infer<typeof SendMethodSchema>;

const FileProgressSchema = z.record(z.string().regex(/^(0|[1-9]\d*)$/u), z.number().int().min(0).max(100));

/** Bytes describe confirmed remote writes (uploads/copies) or bytes handed to HTTP (downloads).
 * Native TAR operations report bytes processed at archive checkpoints.
 * Download completion does not assert that a browser saved the file to disk.
 * Unknown outcomes must never be retried automatically.
 */
export const TransferTaskSchema = z.object({
	id: z.uuid(),
	kind: TransferKindSchema,
	archive: z.literal(true).optional(),
	state: TransferStateSchema,
	label: z.string(),
	source: z.string(),
	destination: z.string(),
	sessionIds: z.array(z.uuid()),
	sessionIdentity: FileSessionIdentitySchema.optional(),
	batchId: z.uuid().optional(),
	paths: z.array(z.string()),
	/** Original selection count when a large path list is abbreviated for transport. */
	pathCount: z.int().positive().optional(),
	destinationPath: z.string(),
	bytes: z.number().nonnegative(),
	totalBytes: z.number().nonnegative().nullable(),
	completedItems: z.number().int().nonnegative(),
	totalItems: z.number().int().nonnegative(),
	currentFile: z.string(),
	fileProgress: FileProgressSchema.optional(),
	speed: z.number().nonnegative(),
	method: TransferMethodSchema.optional(),
	fallback: z.boolean(),
	createdAt: z.number(),
	updatedAt: z.number(),
	retryable: z.boolean(),
	error: ErrorDetailSchema.optional(),
	host: HostConfirmationSchema.optional(),
	replacedBy: z.uuid().optional(),
});

export type TransferTask = z.infer<typeof TransferTaskSchema>;

export const TransferProgressUpdateSchema = TransferTaskSchema.pick({
	id: true,
	bytes: true,
	totalBytes: true,
	completedItems: true,
	totalItems: true,
	currentFile: true,
	fileProgress: true,
	speed: true,
	updatedAt: true,
});

export const TransferEventSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('snapshot'), more: z.boolean(), tasks: z.array(TransferTaskSchema) }),
	z.object({
		type: z.literal('changed'),
		tasks: z.array(TransferTaskSchema),
		progress: z.array(TransferProgressUpdateSchema),
		removed: z.array(z.uuid()),
		directorySessions: z.array(z.uuid()),
	}),
]);

export const isTransferFinished = (state: TransferTask['state']) =>
	['completed', 'skipped', 'failed', 'canceled', 'unknown'].includes(state);

export const canCancelTransfer = (task: TransferTask) =>
	task.state !== 'committing' && task.state !== 'canceling' && !isTransferFinished(task.state);

export const isUncertainTransferError = (code: string | number) =>
	code === 'WORKSPACE_TRANSFER_UNKNOWN' ||
	code === 'OPERATION_OUTCOME_UNKNOWN' ||
	code === 'WORKSPACE_TRANSFER_ROLLBACK_FAILED' ||
	code === 'REMOTE_TOOLS_TRANSFER_CLEANUP';
