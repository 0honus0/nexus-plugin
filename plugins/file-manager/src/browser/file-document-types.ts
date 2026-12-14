import type { DecodedText, ReadTextOptions, SaveTextOptions, TextMetadata } from '../shared/workspace-text-types.js';
import type { PreviewSession } from './preview-document.js';

export interface FileManagerFile {
	readonly source: Pick<PreviewSession, 'signal' | 'readOnly' | 'track'>;
	readonly name: string;
	readonly path: string;
	readonly sessionId: string;
	readonly serverLabel: string;
	readonly size: number;
	/** Resolve another file on the same remote filesystem. Directories cannot be opened as documents. */
	resolvePath(path: string, signal: AbortSignal): Promise<FileManagerFile>;
	readonly mode: 'reuse' | 'new';
	read(maxBytes: number, signal: AbortSignal): Promise<ArrayBuffer>;
	readText(options: ReadTextOptions, signal: AbortSignal): Promise<DecodedText>;
	saveText(body: Blob, options: SaveTextOptions, signal: AbortSignal): Promise<TextMetadata>;
	download(signal: AbortSignal): Promise<void>;
}

export type FileManagerOpenFile = (file: FileManagerFile) => boolean;
