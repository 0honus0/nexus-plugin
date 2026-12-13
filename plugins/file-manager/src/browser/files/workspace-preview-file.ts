import { markRaw } from 'vue';
import type { FileEntry } from '../../shared/workspace-file-types';
import type { FileManagerFile } from '../file-document-types.js';
import type { FileClient } from '../file-client';
import type { WorkspaceTransfers } from '../transfers/workspace-transfers.js';

/** Session-bound remote file operations used by document tabs. */
export class WorkspacePreviewFile implements FileManagerFile {
	readonly name: string;
	readonly path: string;
	readonly size: number;

	constructor(
		private readonly client: FileClient,
		readonly source: FileManagerFile['source'],
		private readonly transfers: Pick<WorkspaceTransfers, 'download'>,
		readonly sessionId: string,
		readonly serverLabel: string,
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
		const active = AbortSignal.any([this.source.signal, signal]);
		const entry = await this.client.resolveFile(this.sessionId, path, active);
		active.throwIfAborted();
		if (entry.kind !== 'file') throw new Error('WORKSPACE_NOT_FILE');
		return new WorkspacePreviewFile(
			this.client,
			this.source,
			this.transfers,
			this.sessionId,
			this.serverLabel,
			entry,
			'reuse',
		);
	}

	async read(maxBytes: number, signal: AbortSignal): Promise<ArrayBuffer> {
		if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError('WORKSPACE_INVALID_REQUEST');
		const active = AbortSignal.any([this.source.signal, signal]);
		active.throwIfAborted();
		const response = await this.client.binary(this.endpoint + new URLSearchParams({ path: this.path }), {
			signal: active,
		});
		const length = response.headers.get('content-length');
		if (length === null || !/^\d+$/u.test(length) || Number(length) > maxBytes) {
			await response.body?.cancel();
			throw new Error('WORKSPACE_PREVIEW_TOO_LARGE');
		}
		const bytes = new Uint8Array(Number(length));
		const reader = response.body?.getReader();
		let offset = 0;
		if (reader) {
			try {
				for (;;) {
					active.throwIfAborted();
					const { value, done } = await reader.read();
					active.throwIfAborted();
					if (done) break;
					if (offset + value.byteLength > maxBytes) throw new Error('WORKSPACE_PREVIEW_TOO_LARGE');
					if (offset + value.byteLength > bytes.length) throw new Error('WORKSPACE_TRANSFER_SIZE_MISMATCH');
					bytes.set(value, offset);
					offset += value.byteLength;
				}
			} catch (cause) {
				await reader.cancel().catch(() => {});
				throw cause;
			} finally {
				reader.releaseLock();
			}
		}
		if (offset !== bytes.length) throw new Error('WORKSPACE_TRANSFER_SIZE_MISMATCH');
		return bytes.buffer;
	}

	async save(body: Blob, expectedHash: string, signal: AbortSignal): Promise<void> {
		const active = AbortSignal.any([this.source.signal, signal]);
		active.throwIfAborted();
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
			signal: active,
		});
		active.throwIfAborted();
	}

	async download(signal: AbortSignal): Promise<void> {
		const active = AbortSignal.any([this.source.signal, signal]);
		active.throwIfAborted();
		await this.transfers.download(this.sessionId, this.path, active);
	}
}
