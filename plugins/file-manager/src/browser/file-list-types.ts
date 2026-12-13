import type { StyleValue, VNode } from 'vue';
import type { UiMenuItem } from 'nexus-terminal/browser/ui';
import type { FileSort, FileSortField } from './files/file-order.js';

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
	readonly multiSelect: boolean;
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
