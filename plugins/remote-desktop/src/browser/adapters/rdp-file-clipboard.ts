import { RdpFileTransferProvider, type FileInfo } from '@devolutions/iron-remote-desktop-rdp';
import {
	RemoteDesktopFailure,
	type RemoteDesktopClipboardProgress,
	type RemoteDesktopFileClipboard,
	type RemoteDesktopFileClipboardState,
} from '../desktop-peer';

function isFileInfo(value: unknown): value is FileInfo {
	return (
		typeof value === 'object' &&
		value !== null &&
		'name' in value &&
		typeof value.name === 'string' &&
		'size' in value &&
		typeof value.size === 'number' &&
		Number.isSafeInteger(value.size) &&
		value.size >= 0 &&
		'lastModified' in value &&
		typeof value.lastModified === 'number' &&
		Number.isFinite(value.lastModified) &&
		(!('path' in value) || value.path === undefined || typeof value.path === 'string') &&
		(!('isDirectory' in value) || value.isDirectory === undefined || typeof value.isDirectory === 'boolean')
	);
}

export class RdpFileClipboard implements RemoteDesktopFileClipboard {
	private closed = false;
	private revision = 0;
	private localFiles = false;
	private pasteOnAccept = false;
	private uploadAwaited = false;
	private uploadFileCount = 0;
	private readonly uploadFailures: unknown[] = [];
	private readonly completedUploads = new Set<number>();
	private uploadProgress: RemoteDesktopFileClipboardState['upload'] = null;
	private readonly files = new Map<string, { info: FileInfo; index: number }>();
	private readonly downloads = new Map<string, RemoteDesktopClipboardProgress>();
	private readonly downloadIds = new Map<number, string>();
	private readonly uploaded = new Map<number, number>();
	private readonly tasks = new Set<Promise<unknown>>();
	private readonly listeners = new Set<(state: RemoteDesktopFileClipboardState) => void>();
	private readonly provider = new RdpFileTransferProvider({ storageBackend: 'blob' });

	constructor(private readonly options: { onFailure(cause: unknown): void; paste(): void }) {
		this.provider.on('files-available', (incoming) => {
			if (this.closed) return;
			this.clearRemoteFiles();
			if (!incoming.every(isFileInfo)) {
				this.options.onFailure(new RemoteDesktopFailure('protocol_failure', 'confirmed'));
				return;
			}
			incoming.forEach((info, index) => {
				this.files.set(`${this.revision}:${index}`, {
					index,
					info: {
						name: info.name,
						size: info.size,
						lastModified: info.lastModified,
						path: info.path,
						isDirectory: info.isDirectory,
					},
				});
			});
			this.publish();
		});
		this.provider.on('upload-progress', (progress) => {
			if (this.closed || !this.uploadProgress) return;
			this.uploaded.set(progress.fileIndex, progress.bytesTransferred);
			this.uploadProgress.transferred = Array.from(this.uploaded.values()).reduce((sum, bytes) => sum + bytes, 0);
			this.uploadProgress.waiting = false;
			this.publish();
		});
		this.provider.on('upload-batch-started', (_, selected) => {
			if (this.closed) return;
			this.uploaded.clear();
			this.uploadFailures.length = 0;
			this.completedUploads.clear();
			this.uploadFileCount = selected.filter((file) => !file.isDirectory).length;
			this.localFiles = true;
			this.uploadProgress = {
				transferred: 0,
				total: selected.reduce((sum, file) => sum + file.size, 0),
				waiting: true,
			};
			this.publish();
		});
		this.provider.on('upload-complete', (_, index) => {
			if (this.closed) return;
			this.completedUploads.add(index);
			if (!this.uploadAwaited && this.completedUploads.size >= this.uploadFileCount) this.uploadProgress = null;
			this.publish();
		});
		this.provider.on('error', (failure) => {
			if (this.closed || failure.direction !== 'upload') return;
			this.uploadFailures.push(failure);
			this.localFiles = false;
			if (failure.fileIndex !== undefined) this.completedUploads.add(failure.fileIndex);
			if (!this.uploadAwaited) {
				if (failure.fileIndex === undefined || this.completedUploads.size >= this.uploadFileCount)
					this.uploadProgress = null;
				this.options.onFailure(new RemoteDesktopFailure('input_failed', 'unknown', { cause: failure }));
			}
			this.publish();
		});
		this.provider.on('download-progress', (progress) => {
			const id = this.downloadIds.get(progress.transferId);
			if (this.closed || !id || !this.downloads.has(id)) return;
			this.downloads.set(id, { transferred: progress.bytesTransferred, total: progress.totalBytes });
			this.publish();
		});
		this.provider.on('format-list-response', (accepted) => {
			if (this.closed || !this.pasteOnAccept) return;
			this.pasteOnAccept = false;
			if (accepted) this.options.paste();
		});
	}

	private publish() {
		if (this.closed) return;
		for (const listener of this.listeners) {
			listener({
				canUpload: !this.uploadAwaited,
				files: Array.from(this.files, ([id, { info }]) => ({
					id,
					name: info.name,
					path: info.path ?? '',
					size: info.size,
					isDirectory: info.isDirectory === true,
				})),
				upload: this.uploadProgress
					? {
							transferred: this.uploadProgress.transferred,
							total: this.uploadProgress.total,
							waiting: this.uploadProgress.waiting,
						}
					: null,
				downloads: Array.from(this.downloads, ([id, progress]) => ({
					id,
					transferred: progress.transferred,
					total: progress.total,
				})),
			});
		}
	}

	private async track<T>(task: Promise<T>): Promise<T> {
		this.tasks.add(task);
		try {
			return await task;
		} finally {
			this.tasks.delete(task);
		}
	}

	clearRemoteFiles() {
		this.revision += 1;
		this.files.clear();
		this.localFiles = false;
		this.publish();
	}

	async upload(selected: File[], paste = false): Promise<void> {
		if (this.closed || this.uploadAwaited || selected.length === 0) {
			throw new RemoteDesktopFailure('input_failed', 'not_dispatched');
		}
		this.clearRemoteFiles();
		this.localFiles = true;
		this.pasteOnAccept = paste;
		this.uploadAwaited = true;
		this.uploaded.clear();
		this.uploadFailures.length = 0;
		this.uploadProgress = {
			transferred: 0,
			total: selected.reduce((sum, file) => sum + file.size, 0),
			waiting: true,
		};
		this.publish();
		try {
			await this.track(this.provider.uploadFiles(selected).completion);
			// The upstream completion also resolves batches containing failed files; event failures remain authoritative.
			if (this.uploadFailures.length) throw new AggregateError(this.uploadFailures, 'RDP file upload failed');
		} catch (cause) {
			this.localFiles = false;
			throw new RemoteDesktopFailure('input_failed', 'unknown', { cause });
		} finally {
			this.uploadAwaited = false;
			this.pasteOnAccept = false;
			this.uploadProgress = null;
			this.publish();
		}
	}

	subscribe(listener: (state: RemoteDesktopFileClipboardState) => void) {
		if (!this.closed) {
			this.listeners.add(listener);
			this.publish();
		}
		return () => this.listeners.delete(listener);
	}

	async download(id: string): Promise<Blob> {
		const original = this.files.get(id);
		if (this.closed || !original || original.info.isDirectory || this.downloads.has(id)) {
			throw new RemoteDesktopFailure('input_failed', 'not_dispatched');
		}
		this.downloads.set(id, { transferred: 0, total: original.info.size });
		this.publish();
		let transferId: number | null = null;
		try {
			const transfer = this.provider.downloadFile(original.info, original.index);
			transferId = transfer.transferId;
			this.downloadIds.set(transferId, id);
			const blob = await this.track(transfer.completion);
			if (this.closed || this.files.get(id) !== original) {
				throw new RemoteDesktopFailure('cancelled', 'confirmed');
			}
			const expectedSize = this.downloads.get(id)?.total ?? original.info.size;
			if (expectedSize > 0 && blob.size !== expectedSize) {
				throw new RemoteDesktopFailure('protocol_failure', 'confirmed');
			}
			return blob;
		} catch (cause) {
			if (cause instanceof RemoteDesktopFailure) throw cause;
			throw new RemoteDesktopFailure('input_failed', 'unknown', { cause });
		} finally {
			if (transferId !== null) this.downloadIds.delete(transferId);
			this.downloads.delete(id);
			this.publish();
		}
	}

	hasFiles(): boolean {
		return this.localFiles || this.files.size > 0 || this.provider.isUploadInProgress();
	}

	isUploading(): boolean {
		return this.provider.isUploadInProgress();
	}

	getBuilderExtensions() {
		return this.provider.getBuilderExtensions();
	}

	setSession(session: Parameters<RdpFileTransferProvider['setSession']>[0]): void {
		this.provider.setSession({
			invokeExtension: (extension) => {
				if (this.closed) {
					extension.free();
					// The provider can finish an async write after dispose. Drain it without calling a freed WASM session.
					return undefined;
				}
				return session.invokeExtension(extension);
			},
		});
	}

	async settled(): Promise<void> {
		await Promise.allSettled([...this.tasks]);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.pasteOnAccept = false;
		this.listeners.clear();
		this.files.clear();
		this.downloads.clear();
		this.downloadIds.clear();
		this.uploaded.clear();
		this.completedUploads.clear();
		this.uploadFailures.length = 0;
		this.provider.dispose();
	}
}
