import { z } from 'zod';
import { privateKeyMaxBytes } from '../../../../shared/browser/credentials/private-key.js';

const PrivateKeySchema = z
	.string()
	.min(1)
	.max(privateKeyMaxBytes)
	.refine((value) => new TextEncoder().encode(value).length <= privateKeyMaxBytes);

export const sshJumpLimit = 8;

export const SshProxySchema = z.strictObject({
	kind: z.literal('proxy'),
	protocol: z.enum(['socks5', 'http-connect']),
	host: z
		.string()
		.trim()
		.min(1)
		.max(253)
		.regex(/^[^\s/\\?#@]+$/u),
	port: z.number().int().min(1).max(65535),
	credentialId: z.uuid().nullable().default(null),
});

export const SshRouteSchema = z.discriminatedUnion('kind', [
	z.strictObject({ kind: z.literal('direct') }),
	SshProxySchema,
	z.strictObject({
		kind: z.literal('jump'),
		connectionIds: z
			.array(z.uuid())
			.min(1)
			.max(sshJumpLimit)
			.refine((ids) => new Set(ids).size === ids.length),
	}),
]);

export type SshRoute = z.infer<typeof SshRouteSchema>;

export const SshFingerprintSchema = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/u);

export const SshJumpFingerprintsSchema = z.record(z.uuid(), SshFingerprintSchema);

export const ConnectionDialStageSchema = z.enum(['route', 'proxy', 'jump', 'forward', 'target']);

export const ConnectionTestIssueSchema = z.strictObject({
	stage: ConnectionDialStageSchema,
	code: z.string().regex(/^(?:CONNECTIONS|CREDENTIALS|SSH)_[A-Z_]+$/u),
	connectionId: z.uuid().optional(),
	host: z.string().optional(),
	port: z.number().int().optional(),
	fingerprint: SshFingerprintSchema.optional(),
	previousFingerprint: SshFingerprintSchema.optional(),
});

export type ConnectionTestIssue = z.infer<typeof ConnectionTestIssueSchema>;

export const ConnectionTestResultSchema = z.discriminatedUnion('ok', [
	z.strictObject({ ok: z.literal(true), durationMs: z.number().int().nonnegative() }),
	z.strictObject({ ok: z.literal(false), issue: ConnectionTestIssueSchema }),
]);

export type ConnectionTestResult = z.infer<typeof ConnectionTestResultSchema>;

const TestCredentialBase = z.object({ username: z.string().trim().min(1).max(120) });

export const TestCredentialSchema = z.discriminatedUnion('type', [
	TestCredentialBase.extend({ type: z.literal('password'), password: z.string().min(1).max(16384) }),
	TestCredentialBase.extend({
		type: z.literal('privateKey'),
		privateKey: PrivateKeySchema,
		passphrase: z.string().max(1024).nullish(),
	}),
]);
