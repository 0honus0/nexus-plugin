import { z } from 'zod';
import { WorkspaceSessionPresentationSchema } from './workspace-layout-types';

const fingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);

const hostTrust = {
	hostKeyFingerprint: fingerprint.optional(),
	jumpHostFingerprints: z.record(z.uuid(), fingerprint).optional(),
};

export const SessionCreateSchema = z.strictObject({
	connectionId: z.uuid(),
	...hostTrust,
});

export const SessionReconnectSchema = z.strictObject({ manual: z.boolean(), ...hostTrust });

export const JumpHostConfirmationSchema = z.object({
	connectionId: z.uuid(),
	host: z.string(),
	port: z.number().int(),
});

export const HostConfirmationSchema = z.object({
	fingerprint,
	previousFingerprint: fingerprint.optional(),
	jump: JumpHostConfirmationSchema.optional(),
});

export const SessionSchema = z.object({
	id: z.uuid(),
	connectionId: z.uuid(),
	name: z.string(),
	state: z.enum(['attached', 'suspended', 'disconnected']),
	markedForSuspend: z.boolean(),
	createdAt: z.number(),
	terminal: z.enum(['running', 'closed', 'lost']),
	attachmentId: z.uuid().optional(),
	outputLogId: z.uuid().optional(),
	presentation: WorkspaceSessionPresentationSchema.optional(),
});

export const SessionListResponseSchema = z.object({ items: z.array(SessionSchema).max(64) });

export type SessionInfo = z.infer<typeof SessionSchema>;

export const SessionRenameSchema = z.object({ name: z.string().trim().min(1).max(160) });

export const SessionHistoryPageSchema = z.strictObject({
	data: z
		.string()
		.max(256 * 1024)
		.refine((text) => new TextEncoder().encode(text).length <= 256 * 1024),
	before: z.number().int().nonnegative().nullable(),
	truncated: z.boolean(),
});

export const TerminalInputSchema = z.discriminatedUnion('type', [
	z.strictObject({ type: z.literal('input'), data: z.string().max(32768), generation: z.uint32() }),
	z.strictObject({
		type: z.literal('resize'),
		cols: z.number().int().min(2).max(500),
		rows: z.number().int().min(1).max(200),
		generation: z.uint32(),
	}),
	z.strictObject({ type: z.literal('close') }),
	z.strictObject({ type: z.literal('latency'), probe: z.uint32() }),
]);

/** Server text frames contain control messages; continuous output is UTF-8 binary. */
export const TerminalControlSchema = z.discriminatedUnion('type', [
	z.object({
		type: z.literal('snapshot'),
		data: z.string(),
		cols: z.number(),
		rows: z.number(),
		closed: z.boolean(),
		lost: z.boolean().optional(),
		generation: z.uint32(),
	}),
	z.object({ type: z.literal('closed') }),
	z.object({ type: z.literal('ssh-lost') }),
	z.object({ type: z.literal('latency'), probe: z.uint32(), sshMs: z.number().int().nonnegative().nullable() }),
]);

const confirmHost = HostConfirmationSchema.extend({ state: z.literal('confirm-host') });

export const SessionCreateResultSchema = z.strictObject({
	result: z.discriminatedUnion('state', [
		z.strictObject({ state: z.literal('created'), session: SessionSchema }),
		confirmHost,
	]),
});

export const SessionReconnectResultSchema = z.strictObject({
	result: z.discriminatedUnion('state', [z.strictObject({ state: z.literal('reconnected') }), confirmHost]),
});

export type SessionCreate = z.output<typeof SessionCreateSchema>;

export type SessionReconnect = z.infer<typeof SessionReconnectSchema>;

export type HostConfirmation = z.infer<typeof HostConfirmationSchema>;

export const WorkspaceSessionsTopic = 'sessions';
