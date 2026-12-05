import { markRaw } from 'vue';
import type { FileEntry } from '../../shared/workspace-file-types';
import type { FileManagerFile } from '../file-document-types.js';
import type { WorkspaceClient } from '../workspace-client';
import type { WorkspaceTransfers } from '../transfers/workspace-transfers.js';

/** Session-bound remote file operations used by document tabs. */
export class WorkspacePreviewFile implements FileManagerFile {
	readonly name: string;
	readonly path: string;
	readonly size: number;

	constructor(
		private readonly client: WorkspaceClient,
		private readonly lifetime: AbortSignal,
		private readonly transfers: Pick<WorkspaceTransfers, 'download'>,
		readonly sessionId: string,
		readonly connectionName: string,
		entry: FileEntry,
		readonly mode: FileManagerFile['mode'],
	) {
		this.name = entry.name;
		this.path = entry.path;
		this.size = entry.size;
		markRaw(this);
	}

	private get endpoint() {
		return 'sessions/' + this.sessionId + '/file?';
	}

	async resolvePath(path: string, signal: AbortSignal): Promise<FileManagerFile> {
		const active = AbortSignal.any([this.lifetime, signal]);
		const entry = await this.client.resolveFile(this.sessionId, path, active);
		active.throwIfAborted();
		if (entry.kind !== 'file') throw new Error('WORKSPACE_NOT_FILE');
		return new WorkspacePreviewFile(
			this.client,
			this.lifetime,
			this.transfers,
			this.sessionId,
			this.connectionName,
			entry,
			'reuse',
		);
	}

	async read(maxBytes: number, signal: AbortSignal): Promise<ArrayBuffer> {
		const active = AbortSignal.any([this.lifetime, signal]);
		const response = await this.client.binary(this.endpoint + new URLSearchParams({ path: this.path }), {
			signal: active,
		});
		const length = response.headers.get('content-length');
		if (length === null || !/^\d+$/u.test(length) || Number(length) > maxBytes) {
			await response.body?.cancel();
			throw new Error('WORKSPACE_PREVIEW_TOO_LARGE');
		}
		return response.arrayBuffer();
	}

	async save(body: Blob, expectedHash: string, signal: AbortSignal): Promise<void> {
		const query = new URLSearchParams({
			path: this.path,
			size: String(body.size),
			overwrite: 'true',
			expectedHash,
		});
		await this.client.binary(this.endpoint + query, {
			method: 'PUT',
			body,
			headers: { 'content-type': 'application/octet-stream' },
			signal: AbortSignal.any([this.lifetime, signal]),
		});
	}

	async download(signal: AbortSignal): Promise<void> {
		const active = AbortSignal.any([this.lifetime, signal]);
		active.throwIfAborted();
		await this.transfers.download(this.sessionId, this.path, active);
	}
}
