import type { FileEntry } from '../../shared/workspace-file-types.js';

export function fileSuffix({ name, kind }: Pick<FileEntry, 'name' | 'kind'>): string {
	if (kind === 'directory') return '';
	const archive = /\.tar\.(?:gz|bz2)$/iu.exec(name);
	const dot = archive?.index ?? name.lastIndexOf('.');
	return dot > 0 && dot < name.length - 1 ? name.slice(dot) : '';
}
