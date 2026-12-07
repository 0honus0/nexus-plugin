import type { FileEntry } from '../../shared/workspace-file-types.js';
import { fileSuffix } from './file-suffix.js';

export interface FileSortKeys {
	names: string[];
	directories: Uint8Array<ArrayBuffer>;
	values?: Float64Array<ArrayBuffer>;
	suffixes?: string[];
	direction: 'asc' | 'desc';
}

export type FileSortField = 'name' | 'type' | 'size' | 'modified';

export interface FileSort {
	field: FileSortField;
	direction: 'asc' | 'desc';
}

const names = new Intl.Collator(undefined, { numeric: true });

export function fileSortKeys(entries: readonly FileEntry[], { field, direction }: FileSort): FileSortKeys {
	const keys: FileSortKeys = {
		names: entries.map((entry) => entry.name),
		directories: Uint8Array.from(entries, (entry) => Number(entry.kind === 'directory')),
		direction,
	};
	if (field === 'type') keys.suffixes = entries.map((entry) => fileSuffix(entry).toLowerCase());
	else if (field !== 'name')
		keys.values = Float64Array.from(entries, (entry) => (field === 'size' ? entry.size : entry.modifiedAt));
	return keys;
}

export function orderedFileIndices(keys: FileSortKeys): Uint32Array<ArrayBuffer> {
	const indices = new Uint32Array(keys.names.length);
	const direction = keys.direction === 'asc' ? 1 : -1;
	const { suffixes, values } = keys;
	const compare = suffixes
		? (a: number, b: number) => names.compare(suffixes[a], suffixes[b])
		: values && ((a: number, b: number) => values[a] - values[b]);
	for (let i = 0; i < indices.length; i++) indices[i] = i;
	return indices.sort(
		(a, b) =>
			keys.directories[b] - keys.directories[a] ||
			(compare
				? direction * compare(a, b) || names.compare(keys.names[a], keys.names[b])
				: direction * names.compare(keys.names[a], keys.names[b])),
	);
}
