import { z } from 'zod';
import { privateKeyMaxBytes } from '../../../../shared/browser/credentials/private-key.js';

const PrivateKeySchema = z
	.string()
	.min(1)
	.max(privateKeyMaxBytes)
	.refine((value) => new TextEncoder().encode(value).length <= privateKeyMaxBytes);

const common = {
	name: z.string().trim().min(1).max(120),
	username: z.string().trim().min(1).max(120),
};

export const PasswordSecretSchema = z.strictObject({ password: z.string().min(1).max(16384) });

export const PrivateKeySecretSchema = z.strictObject({
	privateKey: PrivateKeySchema,
	passphrase: z.string().max(1024).optional(),
});

export const CredentialInputSchema = z.discriminatedUnion('type', [
	z.strictObject({
		...common,
		type: z.literal('password'),
		...PasswordSecretSchema.shape,
	}),
	z.strictObject({
		...common,
		type: z.literal('privateKey'),
		...PrivateKeySecretSchema.shape,
		passphrase: PrivateKeySecretSchema.shape.passphrase.nullable(),
	}),
]);

export const CredentialPatchSchema = z
	.strictObject({
		name: common.name.optional(),
		username: common.username.optional(),
		type: z.enum(['password', 'privateKey']).optional(),
		password: PasswordSecretSchema.shape.password.optional(),
		privateKey: PrivateKeySchema.optional(),
		passphrase: PrivateKeySecretSchema.shape.passphrase.nullable(),
	})
	.refine((v) => Object.keys(v).length > 0);

export const CredentialSchema = z.strictObject({
	id: z.uuid(),
	...common,
	type: z.enum(['password', 'privateKey']),
	hasPassphrase: z.boolean(),
	createdAt: z.number(),
	updatedAt: z.number(),
});

export const CredentialsSnapshotSchema = z.object({
	revision: z.number().int().nonnegative(),
	items: z.array(CredentialSchema),
});

export const CredentialsRevisionSchema = z.strictObject({ revision: z.int().nonnegative() });

export type Credential = z.infer<typeof CredentialSchema>;

export type CredentialInput = z.infer<typeof CredentialInputSchema>;

export type CredentialPatch = z.infer<typeof CredentialPatchSchema>;
