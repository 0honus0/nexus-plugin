import { z } from 'zod';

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
