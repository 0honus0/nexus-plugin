import { z } from 'zod';
import { WorkspaceSessionPresentationSchema } from './workspace-layout-types';

import { HostConfirmationSchema } from '@nexus-terminal/connections/ssh-host-trust';

export const SessionSchema = z.object({
	id: z.uuid(),
	connectionId: z.uuid(),
	endpoint: z.strictObject({
		host: z.string().min(1),
		port: z.number().int().min(1).max(65535),
		fingerprint: HostConfirmationSchema.shape.fingerprint,
		binding: z.string().regex(/^[a-f0-9]{64}$/u),
	}),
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

const TerminalSegmentSchema = z.object({
	data: z.string().max(256 << 10),
	cols: z.int().min(2).max(500),
	rows: z.int().min(1).max(200),
});

export type TerminalSegment = z.infer<typeof TerminalSegmentSchema>;

const TerminalSnapshotSchema = TerminalSegmentSchema.extend({
	type: z.literal('snapshot'),
	attachmentId: z.uuid(),
	closed: z.boolean(),
	lost: z.boolean().optional(),
	generation: z.uint32(),
	offset: z.int().nonnegative(),
	tail: z.array(TerminalSegmentSchema).max(65),
	incomplete: z.boolean(),
});

export type TerminalSnapshot = z.infer<typeof TerminalSnapshotSchema>;

/** Server text frames contain control messages; continuous output is UTF-8 binary. */
export const TerminalControlSchema = z.discriminatedUnion('type', [
	TerminalSnapshotSchema,
	z.object({ type: z.literal('closed') }),
	z.object({ type: z.literal('ssh-lost') }),
	z.object({ type: z.literal('latency'), probe: z.uint32(), sshMs: z.number().int().nonnegative().nullable() }),
]);

const confirmHost = HostConfirmationSchema.extend({ state: z.literal('confirm-host') });

export const SessionTestResultSchema = z.strictObject({
	result: z.discriminatedUnion('state', [
		z.strictObject({ state: z.literal('tested'), durationMs: z.number().int().nonnegative() }),
		confirmHost,
	]),
});

export const SessionCreateResultSchema = z.strictObject({
	result: z.discriminatedUnion('state', [
		z.strictObject({ state: z.literal('created'), session: SessionSchema }),
		confirmHost,
	]),
});

export const SessionReconnectResultSchema = z.strictObject({
	result: z.discriminatedUnion('state', [z.strictObject({ state: z.literal('reconnected') }), confirmHost]),
});

export const WorkspaceSessionsTopic = 'sessions';
