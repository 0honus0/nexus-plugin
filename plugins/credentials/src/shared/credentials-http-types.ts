import { z } from 'zod';
import { CredentialInputSchema } from './credentials-types.js';

export const CreationReceiptSchema = z.strictObject({
	requestId: z.uuid(),
	draftId: z.uuid(),
	observedRevision: z.int().nonnegative(),
});

export type CreationReceipt = z.infer<typeof CreationReceiptSchema>;

export const CredentialCreateRequestSchema = z.union([
	CreationReceiptSchema,
	CreationReceiptSchema.extend({ credential: CredentialInputSchema }),
	z.strictObject({ credential: CredentialInputSchema }),
]);
