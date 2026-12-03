import type { PluginHttpApi, PluginLogApi, PluginScopeApi } from 'nexus-terminal/node';
import { z } from 'zod';
import {
	FileSessionListSchema,
	OpenFileSessionResultSchema,
	OpenFileSessionSchema,
} from '../shared/file-session-types.js';
import type { FileManagerService } from './file-manager-service.js';
import { TransferCancelSchema, TransferRetrySchema } from '../shared/workspace-transfer-http-types.js';
import { TransferTaskSchema } from '../shared/workspace-transfer-types.js';
import { fileHostConfirmation } from './workspace-error.js';
import { workspaceHttp } from './workspace-http-options.js';

const idInput = z.strictObject({ id: z.uuid() });

const postTransfersIdRetryInput = TransferRetrySchema.safeExtend({ id: z.uuid() });

const deleteTransfersHistoryInput = z.strictObject({});

export function registerFileSessionHttp(
	http: PluginHttpApi,
	service: FileManagerService,
	log: PluginLogApi,
	lifetime: PluginScopeApi,
): void {
	http.register([
		{
			method: 'post',
			path: '/transfers/cancel',
			input: TransferCancelSchema,
			output: z.strictObject({}),
			status: 204,
			lifetime,

			handler: (input: z.output<typeof TransferCancelSchema>, signal: AbortSignal) =>
				workspaceHttp(log, signal, () => {
					service.transfers.cancelMany(input.ids);
					return {};
				}),
		},
		{
			method: 'post',
			path: '/transfers/:id/cancel',
			input: idInput,
			output: z.strictObject({}),
			status: 204,
			lifetime,

			handler: (input: z.output<typeof idInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					service.transfers.cancel(input.id);

					return {};
				}),
		},
		{
			method: 'post',
			path: '/transfers/:id/skip',
			input: idInput,
			output: z.strictObject({}),
			status: 204,
			lifetime,

			handler: (input: z.output<typeof idInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, () => {
					service.transfers.skipUpload(input.id);
					return {};
				}),
		},
		{
			method: 'post',
			path: '/transfers/:id/retry',
			input: postTransfersIdRetryInput,
			output: TransferTaskSchema,
			status: 202,
			lifetime,

			handler: (input: z.output<typeof postTransfersIdRetryInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					return service.transfers.retry(input.id, input.overwrite, input.fingerprint);
				}),
		},
		{
			method: 'delete',
			path: '/transfers/history',
			input: deleteTransfersHistoryInput,
			output: z.strictObject({}),
			status: 204,
			lifetime,

			handler: (_input: z.output<typeof deleteTransfersHistoryInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					service.transfers.clear();

					return {};
				}),
		},
		{
			method: 'get',
			path: '/sessions',
			input: deleteTransfersHistoryInput,
			output: FileSessionListSchema,
			status: 200,
			lifetime,

			handler: (_input: z.output<typeof deleteTransfersHistoryInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, () => ({ items: service.list() })),
		},
		{
			method: 'post',
			path: '/sessions',
			input: OpenFileSessionSchema,
			output: OpenFileSessionResultSchema,
			status: 200,
			lifetime,

			handler: (input: z.output<typeof OpenFileSessionSchema>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					try {
						return { result: { state: 'opened' as const, session: await service.open(input, signal) } };
					} catch (cause) {
						const host = fileHostConfirmation(cause);
						if (!host) throw cause;
						return { result: { state: 'confirm-host' as const, ...host } };
					}
				}),
		},
		{
			method: 'delete',
			path: '/sessions/:id',
			input: idInput,
			output: z.strictObject({}),
			status: 204,
			lifetime,

			handler: ({ id }: z.output<typeof idInput>, signal: AbortSignal) =>
				workspaceHttp(log, signal, async () => {
					await service.close(id);
					return {};
				}),
		},
	]);
}
