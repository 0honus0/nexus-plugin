import { PassThrough } from 'node:stream';
import { posix } from 'node:path';
import type { HttpStreamContext, PluginHttpApi, PluginLogApi, PluginScopeApi } from 'nexus-terminal/node';
import { z } from 'zod';
import {
	ArchiveDownloadSelectionSchema,
	ArchiveDownloadTicketSchema,
	FolderUploadConflictsSchema,
	FolderUploadPreflightSchema,
	FolderUploadQuerySchema,
} from '../shared/workspace-transfer-http-types';
import { WorkspaceArchiveDownloads, writeWorkspaceArchive } from './workspace-download-archive';
import { WorkspaceError } from './workspace-error';
import { preflightFolderUpload, uploadWorkspaceFolder } from './workspace-folder-upload';
import { workspaceHttp } from './workspace-http-options';
import type { FileManagerService } from './file-manager-service.js';

const uploadQuery = FolderUploadQuerySchema.extend({ id: z.uuid() });

const uploadPreflight = FolderUploadPreflightSchema.extend({ id: z.uuid() });

const selectionRequest = ArchiveDownloadSelectionSchema.extend({ id: z.uuid() });

const downloadRequest = z.object({ id: z.uuid(), ticket: z.uuid() });

export function registerWorkspaceTreeHttp(
	http: PluginHttpApi,
	service: FileManagerService,
	log: PluginLogApi,
	lifetime: PluginScopeApi,
): void {
	const archives = new WorkspaceArchiveDownloads();
	lifetime.onDispose(() => archives.clear());
	http.register([
		{
			method: 'post',
			path: '/sessions/:id/files/upload-tree/preview',
			input: uploadPreflight,
			output: FolderUploadConflictsSchema,
			lifetime,

			handler: ({ id, directory, manifest }: z.output<typeof uploadPreflight>, signal: AbortSignal) =>
				workspaceHttp(log, signal, () =>
					service
						.sessionFiles(id)
						.files.withTransfer(signal, (sftp, signal) =>
							preflightFolderUpload(sftp, directory, manifest, signal),
						),
				),
		},
		{
			method: 'post',
			path: '/sessions/:id/files/upload-tree',
			body: 'multipart',
			input: uploadQuery,
			lifetime,

			handler: ({ id, directory, taskId }: z.output<typeof uploadQuery>, context: HttpStreamContext) =>
				workspaceHttp(log, context.signal, async () => {
					const source = context.body;
					const contentType = context.headers['content-type'];
					if (!source || !contentType) throw new WorkspaceError('WORKSPACE_INVALID_REQUEST', 415);
					const session = service.sessionFiles(id);
					const task = service.transfers.start(
						{
							id: taskId,
							kind: 'upload',
							label: posix.basename(directory) || '/',
							source: '',
							destination: session.name,
							paths: [],
							destinationPath: directory,
							sessionIds: [id],
						},
						(progress) =>
							session.files.withTransfer(progress.signal, (sftp, signal) =>
								uploadWorkspaceFolder(sftp, directory, source, contentType, signal, progress),
							),
						{ signal: context.signal },
					);
					await task.done;
					await context.reply({ status: 204 });
				}),
		},
		{
			method: 'post',
			path: '/sessions/:id/files/download-archive',
			input: selectionRequest,
			output: ArchiveDownloadTicketSchema,
			status: 201,
			lifetime,

			handler: ({ id, paths }: z.output<typeof selectionRequest>, signal: AbortSignal) =>
				workspaceHttp(log, signal, () =>
					service
						.sessionFiles(id)
						.files.withTransfer(signal, (sftp, signal) => archives.prepare(sftp, id, paths, signal)),
				),
		},
		{
			method: 'get',
			path: '/sessions/:id/files/download-archive/:ticket',
			input: downloadRequest,
			lifetime,

			handler: ({ id, ticket }: z.output<typeof downloadRequest>, context: HttpStreamContext) =>
				workspaceHttp(log, context.signal, async () => {
					const session = service.sessionFiles(id);
					const head = context.method === 'HEAD';
					const archive = archives.get(id, ticket, !head);
					const name = encodeURIComponent(archive.name).replace(
						/['()*]/gu,
						(character) => '%' + character.charCodeAt(0).toString(16),
					);
					const headers = {
						'cache-control': 'no-store',
						'content-type': 'application/zip',
						'content-disposition': "attachment; filename*=UTF-8''" + name,
					};
					if (head) {
						await context.reply({ headers });
						return;
					}
					const body = new PassThrough();
					const controller = new AbortController();
					const task = service.transfers.start(
						{
							kind: 'download',
							archive: true,
							label: archive.name,
							source: session.name,
							destination: '',
							paths: archive.paths,
							destinationPath: '',
							sessionIds: [id],
						},
						(progress) =>
							session.files.withTransfer(progress.signal, (sftp, signal) =>
								writeWorkspaceArchive(sftp, archive, body, signal, progress),
							),
						{ signal: AbortSignal.any([context.signal, controller.signal]) },
					);
					const sending = context.reply({ headers, body }).catch((cause) => {
						controller.abort(cause);
						throw cause;
					});
					const writing = task.done.catch((cause) => {
						body.destroy(cause);
						throw cause;
					});
					const results = await Promise.allSettled([sending, writing]);
					const failure = results.find((item) => item.status === 'rejected');
					if (failure) throw failure.reason;
				}),
		},
	] as const);
}
