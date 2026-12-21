import { isTransferFinished, type TransferTask } from '../../shared/workspace-transfer-types';
import { fileNotice, type FileManagerI18n } from '../file-manager-i18n';

export function hasTransferIssue(task: TransferTask): boolean {
	// Upload conflicts get their action from the browser's pending decision.
	return task.state === 'failed' || task.state === 'unknown';
}

export function transferIssueReason(task: TransferTask, i18n: FileManagerI18n): string {
	const code = task.error?.code;
	if (code !== undefined) {
		const message = fileNotice(code, i18n.language.value);
		if (message) return message;
		if (task.state === 'failed') return i18n.t('errors.unknown', { code });
	}
	return i18n.t(task.state === 'unknown' ? 'transferCenter.unknown' : 'transferCenter.states.' + task.state);
}

export function transferLabel(task: TransferTask, { t, n }: FileManagerI18n) {
	if (!task.pathCount || task.kind === 'compress' || task.kind === 'download') return task.label;
	return t('transferCenter.entries', { count: n(task.pathCount) });
}

export function transferPaths(task: TransferTask, { t, n }: FileManagerI18n) {
	const { kind, label, paths, destinationPath } = task;
	if (task.pathCount) {
		const count = t('transferCenter.entries', { count: n(task.pathCount) });
		return { from: count, to: kind === 'download' ? label : destinationPath };
	}
	const singlePath = paths.length === 1 ? paths[0] : undefined;
	const selection = paths.length > 1 ? t('transferCenter.entries', { count: n(paths.length) }) : undefined;
	// Upload records store the remote output paths.
	if (kind === 'upload') {
		return { from: singlePath ? label : (selection ?? ''), to: singlePath || destinationPath };
	}

	let from = singlePath ?? '';
	if (selection) {
		const directories = new Set(
			paths.map((path) => {
				const entry = path.replace(/\/+$/u, '');
				return entry.slice(0, entry.lastIndexOf('/') + 1);
			}),
		);
		const [directory] = directories;
		from = directories.size === 1 && directory ? directory : selection;
	}
	if (kind === 'download') return { from, to: label };
	if ((kind === 'copy' || kind === 'move') && singlePath && destinationPath) {
		const name = singlePath.replace(/\/+$/u, '').split('/').pop();
		if (name) return { from, to: destinationPath.replace(/\/+$/u, '') + '/' + name };
	}
	return { from, to: destinationPath };
}

/** Group a browser upload batch before selecting active/history, so completed members
 * still contribute to its denominator and the progress never resets mid-batch.
 */
export function indexTransferTasks(tasks: TransferTask[]) {
	const membersById = new Map<string, TransferTask[]>();
	for (const task of tasks) {
		if (task.replacedBy) continue;
		const key = task.batchId ?? task.id;
		const members = membersById.get(key);
		if (members) members.push(task);
		else membersById.set(key, [task]);
	}
	const active: TransferTask[][] = [];
	const history: TransferTask[][] = [];
	for (const members of membersById.values()) {
		const list = members.every((task) => isTransferFinished(task.state)) ? history : active;
		list.push(members);
	}
	return { membersById, active, history };
}

export function groupTransferTasks(batches: TransferTask[][], order: 'createdAt' | 'updatedAt' = 'createdAt') {
	return batches
		.map((members) => {
			if (members.length === 1) return members[0];
			const live = members.filter((task) => !isTransferFinished(task.state));
			const current =
				live.find((task) => task.state === 'transferring') ??
				live.find((task) => task.state !== 'queued' && task.state !== 'canceling') ??
				live[0];
			const failed =
				members.find((task) => task.state === 'unknown') ??
				members.find((task) => task.state === 'failed') ??
				members.find((task) => task.state === 'canceled');
			return {
				...members[0],
				id: members[0].batchId!,
				method: members.every(({ method }) => method === members[0].method) ? members[0].method : undefined,
				fallback: members.some(({ fallback }) => fallback),
				state:
					current?.state ??
					failed?.state ??
					(members.every(({ state }) => state === 'skipped') ? 'skipped' : 'completed'),
				bytes: members.reduce((n, task) => n + task.bytes, 0),
				totalBytes: members.some((task) => task.totalBytes === null)
					? null
					: members.reduce((n, task) => n + task.totalBytes!, 0),
				paths: [...new Set(members.flatMap((task) => task.paths))],
				completedItems: members.filter((task) => task.state === 'completed').length,
				totalItems: members.length,
				speed: live.reduce((n, task) => n + task.speed, 0),
				currentFile: current?.label ?? '',
				error: failed?.error,
				createdAt: members.reduce((earliest, task) => Math.min(earliest, task.createdAt), Infinity),
				updatedAt: members.reduce((latest, task) => Math.max(latest, task.updatedAt), 0),
			};
		})
		.sort((a, b) => b[order] - a[order] || b.createdAt - a.createdAt);
}
