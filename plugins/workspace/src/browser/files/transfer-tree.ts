import { isArchivePathComponent, maxTreeEntries } from '../../shared/workspace-transfer-http-types';
import { WorkspaceModuleError } from '../workspace-error';

export interface UploadTreeEntry {
	readonly path: string;
	readonly file?: File;
}

type DirectoryHandle = FileSystemDirectoryHandle & {
	values(): AsyncIterable<FileSystemDirectoryHandle | FileSystemFileHandle>;
};

export type DirectoryPicker = () => Promise<FileSystemDirectoryHandle>;

type DroppedEntry = FileSystemEntry | File;

function append(entries: UploadTreeEntry[], path: string, file?: File) {
	if (path.length > 4096 || !path.split('/').every(isArchivePathComponent))
		throw new WorkspaceModuleError('WORKSPACE_INVALID_REQUEST');
	if (entries.length >= maxTreeEntries) throw new WorkspaceModuleError('WORKSPACE_TRANSFER_LIMIT');
	entries.push({ path, file });
}

export function droppedEntries(items: DataTransferItemList): DroppedEntry[] {
	return Array.from(items).flatMap((item) => {
		if (item.kind !== 'file') return [];
		const entry = item.webkitGetAsEntry?.() ?? item.getAsFile();
		return entry ? [entry] : [];
	});
}

export async function readDroppedTree(roots: DroppedEntry[], signal: AbortSignal) {
	const entries: UploadTreeEntry[] = [];

	async function visit(entry: FileSystemEntry, parent: string) {
		signal.throwIfAborted();
		const path = parent + entry.name;
		if (entry.isFile) {
			const file = await new Promise<File>((resolve, reject) =>
				(entry as FileSystemFileEntry).file(resolve, reject),
			);
			signal.throwIfAborted();
			append(entries, path, file);
		} else if (entry.isDirectory) {
			append(entries, path);
			const reader = (entry as FileSystemDirectoryEntry).createReader();
			for (;;) {
				signal.throwIfAborted();
				const children = await new Promise<FileSystemEntry[]>((resolve, reject) =>
					reader.readEntries(resolve, reject),
				);
				if (!children.length) break;
				for (const child of children) await visit(child, path + '/');
			}
		}
	}

	for (const root of roots) {
		signal.throwIfAborted();
		if (root instanceof File) append(entries, root.name, root);
		else await visit(root, '');
	}
	return entries;
}

export async function readPickedTree(root: FileSystemDirectoryHandle, signal: AbortSignal) {
	const entries: UploadTreeEntry[] = [];

	async function visit(entry: FileSystemDirectoryHandle | FileSystemFileHandle, parent: string) {
		signal.throwIfAborted();
		const path = parent + entry.name;
		if (entry.kind === 'file') {
			const file = await entry.getFile();
			signal.throwIfAborted();
			append(entries, path, file);
		} else {
			append(entries, path);
			for await (const child of (entry as DirectoryHandle).values()) await visit(child, path + '/');
		}
	}

	await visit(root, '');
	return entries;
}

/** Directory inputs expose relative file paths. Empty directories require directory handles or a drag. */
export function treeFromDirectoryInput(files: File[]) {
	const directories = new Set<string>();
	const entries: UploadTreeEntry[] = [];
	for (const file of files) {
		const path = file.webkitRelativePath || file.name;
		let parent = '';
		for (const part of path.split('/').slice(0, -1)) {
			parent = parent ? parent + '/' + part : part;
			if (directories.has(parent)) continue;
			directories.add(parent);
			append(entries, parent);
		}
		append(entries, path, file);
	}
	return entries;
}

export function treeManifest(entries: readonly UploadTreeEntry[], overwrite: ReadonlySet<string> = new Set()) {
	return {
		entries: entries.map(({ path, file }) =>
			file
				? { kind: 'file', path, size: file.size, ...(overwrite.has(path) && { overwrite: true }) }
				: { kind: 'directory', path },
		),
	};
}

export function treeForm(entries: readonly UploadTreeEntry[], overwrite?: ReadonlySet<string>): FormData {
	const form = new FormData();
	form.append('manifest', JSON.stringify(treeManifest(entries, overwrite)));
	for (const entry of entries) if (entry.file) form.append('file', entry.file, 'file');
	return form;
}
