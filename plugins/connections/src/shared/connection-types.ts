import { z } from 'zod';
import { SshRouteSchema } from './ssh-route-types.js';

export const ConnectionTypeSchema = z.enum(['ssh', 'rdp', 'vnc']);

export type ConnectionType = z.infer<typeof ConnectionTypeSchema>;

export const connectionDefaults: Record<ConnectionType, { port: number; username: boolean; domain: boolean }> = {
	ssh: { port: 22, username: true, domain: false },
	rdp: { port: 3389, username: true, domain: true },
	vnc: { port: 5900, username: false, domain: false },
};

export const TagNameSchema = z.string().trim().min(1).max(40);

const ConnectionProfileSchema = z.strictObject({
	name: z.string().trim().min(1).max(120),
	type: ConnectionTypeSchema,
	host: z
		.string()
		.trim()
		.min(1)
		.max(253)
		.refine((value) => !/[\s/\\?#@]/u.test(value), 'CONNECTION_HOST_INVALID'),
	port: z.number().int().min(1).max(65535),
	credentialId: z.uuid().nullable(),
	username: z.string().trim().max(120),
	domain: z.string().trim().max(120),
	notes: z.string().max(2000),
	tags: z.array(TagNameSchema).max(20),
	route: SshRouteSchema.optional(),
});

const ipv6 = z.ipv6();

function hostOnly(host: string): boolean {
	if (/\p{Cc}/u.test(host)) return false;
	if (!/[:\[\]]/u.test(host)) return true;
	const address = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
	return ipv6.safeParse(address.replace(/%[^%:\[\]]+$/u, '')).success;
}

// Reject embedded ports only on writes. A previously saved malformed address
// must not make every entry in the catalog unreadable.
export const ConnectionInputSchema = ConnectionProfileSchema.extend({
	credentialId: ConnectionProfileSchema.shape.credentialId.default(null),
	username: ConnectionProfileSchema.shape.username.default(''),
	domain: ConnectionProfileSchema.shape.domain.default(''),
	notes: ConnectionProfileSchema.shape.notes.default(''),
	tags: ConnectionProfileSchema.shape.tags.default([]),
}).superRefine((value, ctx) => {
	if (!hostOnly(value.host)) ctx.addIssue({ code: 'custom', path: ['host'], message: 'CONNECTION_HOST_INVALID' });
	if (value.route?.kind === 'proxy' && !hostOnly(value.route.host))
		ctx.addIssue({ code: 'custom', path: ['route', 'host'], message: 'CONNECTION_HOST_INVALID' });
	if (value.type !== 'rdp' && value.domain)
		ctx.addIssue({ code: 'custom', path: ['domain'], message: 'CONNECTION_DOMAIN_INVALID' });
	if (value.type === 'vnc' && value.username)
		ctx.addIssue({ code: 'custom', path: ['username'], message: 'CONNECTION_USERNAME_INVALID' });
	if (value.type !== 'ssh' && value.route && value.route.kind !== 'direct')
		ctx.addIssue({ code: 'custom', path: ['route'], message: 'CONNECTION_ROUTE_INVALID' });
});

export type ConnectionInput = z.infer<typeof ConnectionInputSchema>;

export function canUseAsSshJumpHost(connection: Pick<ConnectionInput, 'type' | 'route'>): boolean {
	return connection.type === 'ssh' && (!connection.route || connection.route.kind === 'direct');
}

export const ConnectionSchema = ConnectionProfileSchema.extend({
	id: z.uuid(),
	createdAt: z.number().int(),
	updatedAt: z.number().int(),
});

export type Connection = z.infer<typeof ConnectionSchema>;

export const TagSchema = z.object({
	id: z.uuid(),
	name: TagNameSchema,
	count: z.number().int().nonnegative(),
});

export type Tag = z.infer<typeof TagSchema>;

export const ConnectionCatalogSchema = z.object({
	connections: z.array(ConnectionSchema),
	tags: z.array(TagSchema),
});

export type ConnectionCatalog = z.infer<typeof ConnectionCatalogSchema>;

export const ConnectionsRevisionSchema = z.strictObject({ revision: z.int().nonnegative() });
