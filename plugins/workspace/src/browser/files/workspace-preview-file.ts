import { markRaw } from 'vue';
import type { FileEntry } from '../../shared/workspace-file-types';
import type { FileManagerFile } from '../file-manager-api';
import type { WorkspaceClient } from '../workspace-client';

/** Session-bound remote file operations used by document tabs. */
export class WorkspacePreviewFile implements FileManagerFile {
	readonly name: string;
	readonly path: string;
	readonly size: number;

	constructor(
		private readonly client: WorkspaceClient,
		private readonly lifetime: AbortSignal,
		readonly sessionId: string,
		private readonly entry: FileEntry,
		readonly mode: FileManagerFile['mode'],
		private readonly downloadEntry: (entry: FileEntry) => Promise<void> | undefined,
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
		return new WorkspacePreviewFile(this.client, this.lifetime, this.sessionId, entry, 'reuse', this.downloadEntry);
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

	async download(): Promise<void> {
		this.lifetime.throwIfAborted();
		await this.downloadEntry(this.entry);
	}
}
