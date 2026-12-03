import type { FileEntry } from '../../shared/workspace-file-types.js';

export interface FileSortKeys {
	names: string[];
	directories: Uint8Array<ArrayBuffer>;
	values?: Float64Array<ArrayBuffer>;
	direction: 'asc' | 'desc';
}

export type FileSortField = 'name' | 'size' | 'modified';

export interface FileSort {
	field: FileSortField;
	direction: 'asc' | 'desc';
}

const names = new Intl.Collator(undefined, { numeric: true });

export function fileSortKeys(entries: readonly FileEntry[], { field, direction }: FileSort): FileSortKeys {
	return {
		names: entries.map((entry) => entry.name),
		directories: Uint8Array.from(entries, (entry) => Number(entry.kind === 'directory')),
		direction,
		values:
			field === 'name'
				? undefined
				: Float64Array.from(entries, (entry) => (field === 'size' ? entry.size : entry.modifiedAt)),
	};
}

export function orderedFileIndices(keys: FileSortKeys): Uint32Array<ArrayBuffer> {
	const indices = new Uint32Array(keys.names.length);
	const direction = keys.direction === 'asc' ? 1 : -1;
	for (let i = 0; i < indices.length; i++) indices[i] = i;
	return indices.sort(
		(a, b) =>
			keys.directories[b] - keys.directories[a] ||
			(keys.values
				? direction * (keys.values[a] - keys.values[b]) || names.compare(keys.names[a], keys.names[b])
				: direction * names.compare(keys.names[a], keys.names[b])),
	);
}
