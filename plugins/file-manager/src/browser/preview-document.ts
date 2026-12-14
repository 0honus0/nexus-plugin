import { shallowRef, type Ref } from 'vue';
import type { PluginWindowApi } from 'nexus-terminal/browser';
import type { FileManagerFile } from './file-document-types.js';
import type { editor } from 'monaco-editor/editor/editor.api';
import type { PreviewFormat } from './preview-formats.js';
import type { DecodedText, EncodingChoice, TextMetadata } from '../shared/workspace-text-types.js';

const endings = /\r\n|\r|\n/gu;

export const lineEndings = { '\n': 'LF', '\r\n': 'CRLF', '\r': 'CR', mixed: 'Mixed' } as const;

export type LineEnding = keyof typeof lineEndings;

export interface TextDocument extends TextMetadata {
	original: string;
	draft: string;
	lineEnding: LineEnding;
	originalLineEnding: LineEnding;
	mixedLineEndings: readonly string[];
}

function detectLineEnding(text: string): LineEnding {
	if (!text.includes('\r')) return '\n';
	if (!text.includes('\n')) return '\r';
	return /\r(?!\n)|(?<!\r)\n/u.test(text) ? 'mixed' : '\r\n';
}

export function openText({ text, ...metadata }: DecodedText): TextDocument {
	const originalLineEnding = detectLineEnding(text);
	const draft = originalLineEnding === '\n' ? text : text.replace(/\r\n?/gu, '\n');
	return {
		...metadata,
		original: draft,
		draft,
		lineEnding: originalLineEnding,
		originalLineEnding,
		mixedLineEndings: originalLineEnding === 'mixed' ? (text.match(endings) ?? []) : [],
	};
}

export function applyLineEndings(draft: string, lineEnding: LineEnding, original: readonly string[]): string {
	if (lineEnding === '\n') return draft;
	if (lineEnding !== 'mixed') return draft.replaceAll('\n', lineEnding);
	let index = 0;
	return draft.replaceAll('\n', () => original[index++] ?? original[0] ?? '\n');
}

export class PreviewDocument {
	id: string;
	mode: 'preview' | 'edit' | 'split';
	encodingChoice: EncodingChoice = 'auto';
	undecodedHash?: string;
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
