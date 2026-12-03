import { posix } from 'node:path';
import type { FileEntry, FileSearchResult } from '../shared/workspace-file-types';

const maxMatches = 1000;

const maxDirectories = 4096;

export interface DirectorySearchOptions {
	matches(name: string): boolean;
	matchLimit: number;
	directoryLimit: number;
}

export interface DirectorySearchResult {
	path: string;
	matches: FileEntry[];
	directories: string[];
	moreMatches: boolean;
	moreDirectories: boolean;
}

/** SFTP-only search, matching legacy filename search. Never follows symlinks or executes a shell.
 * Bound traversal and output so a search from / cannot exhaust the host; partial results are explicit.
 * Cancelling a caller stops scheduling, without closing the SFTP channel shared by other operations.
 */
export async function searchRemoteFiles(
	scan: (path: string, options: DirectorySearchOptions) => Promise<DirectorySearchResult>,
	path: string,
	query: string,
	signal: AbortSignal,
): Promise<FileSearchResult> {
	signal.throwIfAborted();
	const normalized = query.toLocaleLowerCase();

	const matches = (name: string) => name.toLocaleLowerCase().includes(normalized);

	const root = await scan(path, { matches, matchLimit: maxMatches, directoryLimit: maxDirectories - 1 });
	const queue = [root];
	const pendingPaths: string[] = [];
	const entries: FileSearchResult['entries'] = [];
	let scanned = 1,
		truncated = false;
	while (queue.length) {
		signal.throwIfAborted();
		for (const directory of queue.splice(0)) {
			for (const entry of directory.matches) {
				if (entries.length === maxMatches) return { entries, truncated: true };
				entries.push({ ...entry, relativePath: posix.relative(root.path, entry.path) });
			}
			if (directory.moreMatches) return { entries, truncated: true };
			truncated ||= directory.moreDirectories;
			for (const child of directory.directories) {
				if (scanned + pendingPaths.length < maxDirectories) pendingPaths.push(child);
				else {
					truncated = true;
					break;
				}
			}
		}
		while (pendingPaths.length && !queue.length) {
			signal.throwIfAborted();
			const batch = pendingPaths.splice(0, 8);
			scanned += batch.length;
			const options = {
				matches,
				matchLimit: maxMatches - entries.length,
				directoryLimit: maxDirectories - scanned - pendingPaths.length,
			};
			const results = await Promise.allSettled(batch.map((child) => scan(child, options)));
			for (const result of results) {
				if (result.status === 'fulfilled') queue.push(result.value);
				else if ([2, 3].includes((result.reason as { code?: number }).code ?? -1)) truncated = true;
				else throw result.reason;
			}
		}
	}
	return { entries, truncated };
}
