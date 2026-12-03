import { z } from 'zod';
import { Readable } from 'node:stream';
import { TerminalDirectorySchema } from '../shared/terminal-directory-types.js';
import {
	SessionCreateSchema,
	SessionListResponseSchema,
	SessionReconnectSchema,
	SessionReconnectResultSchema,
	SessionSchema,
	SessionRenameSchema,
	SessionHistoryPageSchema,
} from '../shared/workspace-types';
import type { WorkspaceService } from './workspace-service.js';

import { workspaceHttp } from './workspace-http-options.js';
import type { HttpStreamContext, PluginHttpApi, PluginLogApi, PluginScopeApi } from 'nexus-terminal/node';
import { SessionCreateResultSchema } from '../shared/workspace-types.js';
import { WorkspaceError } from './workspace-error.js';
import { WorkspaceSessionPresentationSchema } from '../shared/workspace-layout-types';

const empty = z.strictObject({});

const getSessionsIdTerminalDirectoryInput = z.object({ id: z.uuid() });

const postSessionsIdTerminalDirectoryInput = TerminalDirectorySchema.safeExtend({ id: z.uuid() });

const suspendSessionInput = z.object({
	id: z.uuid(),
	attachmentId: z.uuid().optional(),
	presentation: WorkspaceSessionPresentationSchema.optional(),
});

const reconnectSessionInput = SessionReconnectSchema.extend({ id: z.uuid() });

const logInput = z.object({ id: z.uuid(), logId: z.uuid() });

const pageInput = logInput.extend({ before: z.coerce.number().int().nonnegative().optional() });

const renameInput = logInput.extend(SessionRenameSchema.shape);

function hostConfirmation(cause: unknown) {
	if (!(cause instanceof WorkspaceError) || !cause.fingerprint) throw cause;
	return {
		state: 'confirm-host' as const,
		fingerprint: cause.fingerprint,
		previousFingerprint: cause.previousFingerprint,
		jump: cause.jump,
	};
}

export function registerWorkspaceSessionHttp(
	http: PluginHttpApi,
	service: WorkspaceService,
	log: PluginLogApi,
	lifetime: PluginScopeApi,
): void {
	http.register([
		{
			method: 'get',
			path: '/sessions/:id/terminal-directory',
			input: getSessionsIdTerminalDirectoryInput,
			output: TerminalDirectorySchema,
			status: 200,
			lifetime,

			handler: (input: z.output<typeof getSessionsIdTerminalDirectoryInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					return service.terminalDirectory(input.id).read(signal);
				}),
		},
		{
			method: 'post',
			path: '/sessions/:id/terminal-directory',
			input: postSessionsIdTerminalDirectoryInput,
			output: TerminalDirectorySchema,
			status: 200,
			lifetime,

			handler: (input: z.output<typeof postSessionsIdTerminalDirectoryInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					const { path } = input;
					return service.terminalDirectory(input.id).change(path, signal);
				}),
		},
		{
			method: 'get',
			path: '/sessions',
			input: empty,
			output: SessionListResponseSchema,
			status: 200,
			lifetime,

			handler: (_input: z.output<typeof empty>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					return { items: service.list() };
				}),
		},
		{
			method: 'post',
			path: '/sessions',
			input: SessionCreateSchema,
			output: SessionCreateResultSchema,
			status: 200,
			lifetime,

			handler: (input: z.output<typeof SessionCreateSchema>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					try {
						return { result: { state: 'created' as const, session: await service.create(input, signal) } };
					} catch (cause) {
						return { result: hostConfirmation(cause) };
					}
				}),
		},
		{
			method: 'post',
			path: '/sessions/:id/reconnect',
			input: reconnectSessionInput,
			output: SessionReconnectResultSchema,
			status: 200,
			lifetime,

			handler: ({ id, ...input }: z.output<typeof reconnectSessionInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					try {
						await service.reconnect(id, input, signal);
						return { result: { state: 'reconnected' as const } };
					} catch (cause) {
						return { result: hostConfirmation(cause) };
					}
				}),
		},
		{
			method: 'delete',
			path: '/sessions/:id',
			input: getSessionsIdTerminalDirectoryInput,
			output: z.strictObject({}),
			status: 204,
			lifetime,

			handler: (input: z.output<typeof getSessionsIdTerminalDirectoryInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					await service.close(input.id);

					return {};
				}),
		},
		{
			method: 'delete',
			path: '/sessions/:id/suspended',
			input: logInput,
			output: z.strictObject({}),
			status: 204,
			lifetime,

			handler: (input: z.output<typeof logInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					await service.closeSuspended(input.id, input.logId);
					return {};
				}),
		},
		{
			method: 'patch',
			path: '/sessions/:id/suspended',
			input: renameInput,
			output: SessionSchema,
			status: 200,
			lifetime,

			handler: ({ id, name, logId }: z.output<typeof renameInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => service.renameSuspended(id, name, logId)),
		},
		{
			method: 'get',
			path: '/sessions/:id/history',
			input: pageInput,
			output: SessionHistoryPageSchema,
			status: 200,
			lifetime,

			handler: ({ id, logId, before }: z.output<typeof pageInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => service.historyPage(id, logId, before)),
		},
		{
			method: 'get',
			path: '/sessions/:id/history/export',
			input: logInput,
			lifetime,

			handler: ({ id, logId }: z.output<typeof logInput>, context: HttpStreamContext) =>
				workspaceHttp(log, context.signal, async () => {
					const { name, data } = service.exportSessionLog(id, logId);
					await context.reply({
						status: 200,
						headers: {
							'content-type': 'application/octet-stream',
							'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name),
							'content-length': data.byteLength,
							'cache-control': 'no-store',
						},
						body: context.method === 'HEAD' ? undefined : Readable.from([data]),
					});
				}),
		},
		{
			method: 'patch',
			path: '/sessions/:id/mark',
			input: z.object({ id: z.uuid(), marked: z.boolean(), attachmentId: z.uuid().optional() }),
			output: SessionSchema,
			status: 200,
			lifetime,

			handler: (input: { id: string; marked: boolean; attachmentId?: string }, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => service.markForSuspend(input.id, input.marked, input)),
		},
		{
			method: 'post',
			path: '/sessions/:id/release',
			input: suspendSessionInput,
			output: z.strictObject({}),
			status: 204,
			lifetime,

			handler: (input: z.output<typeof suspendSessionInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					await service.release(input.id, input.presentation, input);
					return {};
				}),
		},
		{
			method: 'post',
			path: '/sessions/:id/suspend',
			input: suspendSessionInput,
			output: SessionSchema,
			status: 200,
			lifetime,

			handler: (input: z.output<typeof suspendSessionInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					return service.suspend(input.id, input.presentation, input);
				}),
		},
	] as const);
}
