import { shallowRef, type Ref } from 'vue';
import type { PluginWindowApi } from 'nexus-terminal/browser';
import type { FileManagerFile } from './file-document-types.js';
import type { editor } from 'monaco-editor/editor/editor.api';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { PreviewFormat } from './preview-formats.js';
import type { DecodedText, EncodingChoice, TextEncoding } from './text-encoding.js';

const endings = /\r\n|\r|\n/gu;

export const lineEndings = { '\n': 'LF', '\r\n': 'CRLF', '\r': 'CR', mixed: 'Mixed' } as const;

export type LineEnding = keyof typeof lineEndings;

export interface TextDocument {
	original: string;
	draft: string;
	hash: string;
	bom: boolean;
	encoding: TextEncoding;
	lineEnding: LineEnding;
	originalLineEnding: LineEnding;
	mixedLineEndings: readonly string[];
}

export function openText(decoded: DecodedText, bytes: ArrayBuffer): TextDocument {
	const separators = decoded.text.match(endings) ?? [];
	const first = separators[0];
	const originalLineEnding = separators.some((separator) => separator !== first)
		? 'mixed'
		: first === '\r\n' || first === '\r'
			? first
			: '\n';
	const text = decoded.text.replace(endings, '\n');
	return {
		original: text,
		draft: text,
		hash: bytesToHex(sha256(new Uint8Array(bytes))),
		bom: decoded.bom,
		encoding: decoded.encoding,
		lineEnding: originalLineEnding,
		originalLineEnding,
		mixedLineEndings: originalLineEnding === 'mixed' ? separators : [],
	};
}

export function applyLineEndings(draft: string, lineEnding: LineEnding, original: readonly string[]): string {
	if (lineEnding !== 'mixed') return draft.replaceAll('\n', lineEnding);
	let index = 0;
	return draft.replaceAll('\n', () => original[index++] ?? original[0] ?? '\n');
}

export class PreviewDocument {
	id: string;
	mode: 'preview' | 'edit' | 'split';
	encodingChoice: EncodingChoice = 'auto';
	bytes?: ArrayBuffer;
	text?: TextDocument;
	editorViewState?: editor.ICodeEditorViewState;
	saving = false;

	constructor(
		public file: FileManagerFile,
		public format: PreviewFormat,
	) {
		this.id = JSON.stringify([file.sessionId, file.path]);
		this.mode = format.kind === 'text' ? 'edit' : 'preview';
	}
}

export function isDirty(document: Pick<PreviewDocument, 'text'>) {
	const text = document.text;
	return !!text && (text.draft !== text.original || text.lineEnding !== text.originalLineEnding);
}

/** One file session may have documents in several independent preview windows. */
export class PreviewSession {
	readonly #documents = new Map<PreviewDocument, { view: PluginWindowApi; active: Ref<string | undefined> }>();
	readonly #readOnly = shallowRef(false);

	constructor(readonly signal: AbortSignal) {
		signal.throwIfAborted();
		signal.addEventListener(
			'abort',
			() => {
				this.#readOnly.value = true;
				this.#documents.clear();
			},
			{ once: true },
		);
	}

	get readOnly(): boolean {
		return this.#readOnly.value;
	}

	track(document: PreviewDocument, view: PluginWindowApi, active: Ref<string | undefined>): () => void {
		if (!this.signal.aborted) this.#documents.set(document, { view, active });
		return () => this.#documents.delete(document);
	}

	canClose(): boolean {
		for (const [document, { view, active }] of this.#documents) {
			if (!view.signal.aborted && (document.saving || isDirty(document))) {
				active.value = document.id;
				view.focus();
				return false;
			}
		}
		return !this.readOnly;
	}

	/** Prevent new edits until the source has closed or its close was vetoed. */
	pause(attempt: AbortSignal): void {
		if (attempt.aborted || this.signal.aborted) return;
		this.#readOnly.value = true;
		attempt.addEventListener(
			'abort',
			() => {
				this.#readOnly.value = this.signal.aborted;
			},
			{ once: true, signal: this.signal },
		);
	}
}
