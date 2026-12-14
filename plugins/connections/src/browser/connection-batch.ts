import { z } from 'zod';
import type { Credential } from '@nexus-terminal/credentials/credentials-client-api';
import {
	ConnectionInputSchema,
	canUseAsSshJumpHost,
	type Connection,
	type ConnectionInput,
} from '../shared/connection-types.js';
import { SshProxySchema, sshJumpLimit } from '../shared/ssh-route-types.js';
import { acceptsCredential } from './credential-selection.js';

const fields = ConnectionInputSchema.shape;

// An exchange document cannot refer to local credentials or connection IDs.
const PortableProfile = z.strictObject({
	name: fields.name,
	type: fields.type,
	host: fields.host,
	port: fields.port,
	tags: fields.tags,
	route: z
		.discriminatedUnion('kind', [
			z.strictObject({ kind: z.literal('direct') }),
			SshProxySchema.omit({ credentialId: true }),
			z.strictObject({
				kind: z.literal('jump'),
				rows: z
					.array(z.int().positive())
					.min(1)
					.max(sshJumpLimit)
					.refine((rows) => new Set(rows).size === rows.length),
			}),
		])
		.optional(),
});

export interface BatchRow {
	input: ConnectionInput;
	existing?: Pick<Connection, 'id' | 'updatedAt'>;
	/** One-based references to direct SSH rows in this file only. */
	jumps?: readonly number[];
}

export function exportProfiles(items: readonly Connection[]) {
	const positions = new Map(items.map(({ id }, index) => [id, index + 1]));
	const rows = items.map(({ name, type, host, port, tags, route }) => {
		let portable: z.infer<typeof PortableProfile>['route'];
		if (route?.kind === 'proxy') {
			// Explicit fields ensure new protocol properties cannot leak into files.
			portable = { kind: 'proxy', protocol: route.protocol, host: route.host, port: route.port };
		} else if (route?.kind === 'jump') {
			portable = {
				kind: 'jump',
				rows: route.connectionIds.map((id) => {
					const row = positions.get(id);
					if (!row) throw new Error('CONNECTIONS_BATCH_INCLUDE_JUMPS');
					return row;
				}),
			};
		}
		return { name, type, host, port, tags, route: portable };
	});
	validateProfiles(rows);
	return JSON.stringify(rows, null, 2);
}

export function importProfiles(text: string): BatchRow[] {
	let source: unknown;
	try {
		source = JSON.parse(text);
	} catch {
		throw new Error('CONNECTIONS_BATCH_INVALID_FILE');
	}
	return validateProfiles(source);
}

function validateProfiles(source: unknown): BatchRow[] {
	if (!Array.isArray(source) || !source.length) throw new Error('CONNECTIONS_BATCH_INVALID_FILE');
	const rows = source.map((raw, index) => {
		const parsed = PortableProfile.safeParse(raw);
		if (!parsed.success) throw new InvalidProfile(index + 1);
		const { route, ...profile } = parsed.data;
		const jumps = route?.kind === 'jump' ? route.rows : undefined;
		const input = ConnectionInputSchema.safeParse({
			...profile,
			route: route?.kind === 'jump' ? undefined : route,
		});
		if (!input.success || (jumps && profile.type !== 'ssh')) throw new InvalidProfile(index + 1);
		return { input: input.data, jumps };
	});
	for (const [index, { jumps }] of rows.entries()) {
		for (const number of jumps ?? []) {
			const jump = rows[number - 1];
			if (!jump || jump.jumps || !canUseAsSshJumpHost(jump.input)) throw new InvalidProfile(index + 1);
		}
	}
	return rows;
}

export class InvalidProfile extends Error {
	constructor(readonly row: number) {
		super('CONNECTIONS_BATCH_INVALID_ROW');
	}
}

export type BatchField = 'addTag' | 'tags' | 'notes' | 'port' | 'username' | 'domain' | 'credential' | 'route';

export function editProfiles(
	items: readonly Connection[],
	field: BatchField,
	value: string,
	credentials: readonly Credential[],
	catalog: readonly Connection[],
): BatchRow[] {
	const method = field === 'credential' ? credentials.find((item) => item.id === value) : undefined;
	const proxy = field === 'route' ? catalog.find((item) => item.id === value)?.route : undefined;
	const used = new Set(catalog.flatMap((item) => (item.route?.kind === 'jump' ? item.route.connectionIds : [])));
	return items.map(({ id, createdAt: _createdAt, updatedAt, ...profile }, index) => {
		switch (field) {
			case 'port':
				profile.port = Number(value);
				break;
			case 'notes':
				profile.notes = value;
				break;
			case 'tags':
				profile.tags = value
					.split(/\r?\n/u)
					.map((tag) => tag.trim())
					.filter(Boolean);
				break;
			case 'addTag': {
				const key = value.trim().normalize('NFKC').toLowerCase();
				if (!profile.tags.some((tag) => tag.normalize('NFKC').toLowerCase() === key))
					profile.tags = [...profile.tags, value];
				break;
			}
			case 'credential':
				if (value !== 'none' && (!method || !acceptsCredential(profile.type, method.type)))
					throw new InvalidProfile(index + 1);
				profile.credentialId = method?.id ?? null;
				if (method) profile.username = '';
				break;
			case 'username':
				if (profile.type === 'vnc' || profile.credentialId) throw new InvalidProfile(index + 1);
				profile.username = value;
				break;
			case 'domain':
				if (profile.type !== 'rdp') throw new InvalidProfile(index + 1);
				profile.domain = value;
				break;
			case 'route':
				if (profile.type !== 'ssh' || (value !== 'direct' && (proxy?.kind !== 'proxy' || used.has(id))))
					throw new InvalidProfile(index + 1);
				profile.route = value === 'direct' ? undefined : proxy;
				break;
		}
		const result = ConnectionInputSchema.safeParse(profile);
		if (!result.success) throw new InvalidProfile(index + 1);
		return { input: result.data, existing: { id, updatedAt } };
	});
}
