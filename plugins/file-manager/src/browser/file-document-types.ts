export interface FileManagerFile {
	readonly name: string;
	readonly path: string;
	readonly sessionId: string;
	readonly connectionName: string;
	readonly size: number;
	/** Resolve another file on the same remote filesystem. Directories cannot be opened as documents. */
	resolvePath(path: string, signal: AbortSignal): Promise<FileManagerFile>;
	readonly mode: 'reuse' | 'new';
	read(maxBytes: number, signal: AbortSignal): Promise<ArrayBuffer>;
	save(body: Blob, expectedHash: string, signal: AbortSignal): Promise<void>;
	download(signal: AbortSignal): Promise<void>;
}

export type FileManagerOpenFile = (file: FileManagerFile) => boolean;
