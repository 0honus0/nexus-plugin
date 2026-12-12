import type { FileEntry } from '../../shared/workspace-file-types';

export type FileMenuContext = FileEntry | 'selection' | undefined;

export function fileMenuContext(
	entry: FileEntry | undefined,
	multiSelect: boolean,
	selected: FileEntry[],
): FileMenuContext {
	if (!entry || entry.name === '..') return entry;
	// Keep the menu bound to the selection even if a refresh removes some or all selected rows.
	return multiSelect || selected.length > 1 || selected[0]?.path === entry.path ? 'selection' : entry;
}

export function fileMenuTargets(context: FileMenuContext, selected: FileEntry[]) {
	if (context === 'selection') return { entry: selected.length === 1 ? selected[0] : undefined, entries: selected };
	return { entry: context, entries: context && context.name !== '..' ? [context] : [] };
}
