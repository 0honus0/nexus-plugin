import type { Component, EmitFn, StyleValue, VNode } from 'vue';
import type { UiMenuItem } from 'nexus-terminal/browser/ui';
import type { FileSort, FileSortField } from './files/file-order.js';

export interface FileManagerFile {
	readonly name: string;
	readonly path: string;
	readonly sessionId: string;
	readonly size: number;
	/** Resolve another file on the same remote filesystem. Directories cannot be opened as documents. */
	resolvePath(path: string, signal: AbortSignal): Promise<FileManagerFile>;
	readonly mode: 'reuse' | 'new';
	read(maxBytes: number, signal: AbortSignal): Promise<ArrayBuffer>;
	save(body: Blob, expectedHash: string, signal: AbortSignal): Promise<void>;
	download(): Promise<void>;
}

export type FileManagerOpenFile = (file: FileManagerFile) => boolean;

export interface FileManagerListEntry {
	readonly path: string;
	readonly name: string;
	readonly kind: 'directory' | 'file' | 'link' | 'other';
	readonly size: number;
	/** Modification time in milliseconds since the Unix epoch. */
	readonly modifiedAt: number;
	readonly mode: number;
	/** Display path relative to the search root, present for search results. */
	readonly relativePath?: string;
}

export interface FileManagerListProps {
	/** Entries in display order, including the parent row when available. */
	readonly entries: readonly FileManagerListEntry[];
	readonly selectedPaths: ReadonlySet<string>;
	readonly cutPaths: ReadonlySet<string>;
	readonly filesOnly?: boolean;
	readonly enabled: boolean;
	readonly busy: boolean;
	readonly menuDisabled: boolean;
	readonly menuItems: UiMenuItem[];
	readonly emptyTitle?: string;
	readonly fileScaleStyle: StyleValue;
	readonly locale: string;
	readonly scale?: number;
	readonly sort?: FileSort;
	readonly draggable?: boolean;
	readonly dropPath?: string;
	t(key: string, params?: Record<string, string | number>): string;
	isParent(entry: FileManagerListEntry): boolean;
	displayName(entry: FileManagerListEntry): string;
	size(bytes: number): string;
	modifiedDate(time: number): string;
}

export type FileManagerListEmits = {
	menu: [id: string];
	select: [entry: FileManagerListEntry, event: MouseEvent];
	open: [entry: FileManagerListEntry, event: MouseEvent];
	enter: [entry: FileManagerListEntry, event: KeyboardEvent];
	/** Set the active menu target, or pass undefined for the list background. */
	context: [entry: FileManagerListEntry | undefined];
	/** Prepare the row selection before showing its context menu. */
	prepare: [entry: FileManagerListEntry];
	prefetch: [entry: FileManagerListEntry, event: PointerEvent];
	cancelPrefetch: [];
	sort: [field: FileSortField];
};

export interface FileManagerListSlots {
	icon?(scope: { entry: FileManagerListEntry }): VNode[];
}

export interface FileManagerListNavigation {
	/** Focusable scroll container, or null while it is unmounted. */
	readonly viewport: HTMLElement | null;
	/** Bring the entry at this index in props.entries into view and focus it. */
	focusEntry(index: number): void | Promise<void>;
	/** Set the scroll offset in the viewport's CSS pixels. */
	scrollToOffset(offset: number): void;
}

/**
 * Render entries in their supplied order and pass the original entries and DOM events back.
 * Use focusable rows with `data-file-path` set to the entry path and `aria-pressed` set from selectedPaths.
 * Let keyboard events bubble to the file pane and expose the navigation controls from the component.
 */
export type FileManagerListComponent = new () => FileManagerListNavigation & {
	$props: FileManagerListProps;
	$emit: EmitFn<FileManagerListEmits>;
	$slots: FileManagerListSlots;
};

export interface FileManagerPresentation {
	readonly list: FileManagerListComponent;
	open: FileManagerOpenFile;
}

export interface WorkspaceFileManagerApi {
	registerFilePresentation(presentation: FileManagerPresentation): { readonly view: Component; unregister(): void };
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/workspace': { readonly fileManager: WorkspaceFileManagerApi };
	}
}
