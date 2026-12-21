import type { InjectionKey } from 'vue';
import { isTransferFinished, type TransferTask } from '../../shared/workspace-transfer-types';
import type { FileManagerI18n } from '../file-manager-i18n';
import { hasTransferIssue, transferPaths } from './transfer-presentation';

export const transferPopoverKey: InjectionKey<(close: () => void) => () => void> = Symbol('transfer-popover');

export type TransferDisplayState = TransferTask['state'] | 'partial';

export interface TransferEndpoint {
	readonly key: string;
	readonly name: string;
	readonly path: string;
	readonly local: boolean;
	readonly method?: string;
}

export interface TransferReceiver extends TransferEndpoint {
	readonly state?: TransferDisplayState;
	readonly members: readonly TransferTask[];
}

export function transferDisplayState(task: TransferTask, members: readonly TransferTask[]): TransferDisplayState {
	return task.state === 'failed' && members.some((member) => member.state === 'completed') ? 'partial' : task.state;
}

export function transferRoute(task: TransferTask, members: readonly TransferTask[], i18n: FileManagerI18n) {
	const local = i18n.t('transferCenter.local');
	const { from } = transferPaths(task, i18n);
	const source: TransferEndpoint = { key: task.id, name: task.source || local, path: from, local: !task.source };
	const individualTargets = task.kind === 'copy' && members.length > 1;
	const receivers: TransferReceiver[] = (individualTargets ? members : [task]).map((receiver) => {
		const related = individualTargets ? [receiver] : members;
		const state = transferDisplayState(receiver, related);
		return {
			key: receiver.id,
			method:
				individualTargets && receiver.method ? i18n.t('transferCenter.methods.' + receiver.method) : undefined,
			name: receiver.destination || local,
			path: transferPaths(receiver, i18n).to,
			local: !receiver.destination,
			state:
				individualTargets || related.some(hasTransferIssue) || ['canceled', 'conflict'].includes(state)
					? state
					: undefined,
			members: related,
		};
	});
	return { source, receivers };
}

const units = ['B', 'KB', 'MB', 'GB', 'TB'];

function unitIndex(value: number) {
	return Math.max(0, Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10)));
}

function reading(value: number, index: number, n: FileManagerI18n['n']) {
	return n(Math.round((value / 1024 ** index) * 10) / 10);
}

// Tenths of a GB can hide over 100 MiB of real activity on a slow link.
function uploadReading(value: number, index: number, n: FileManagerI18n['n']) {
	const scale = index >= 3 ? 1000 : 10;
	return n(Math.floor((value / 1024 ** index) * scale) / scale);
}

function percentOf(value: number, total: number | null, precise = false) {
	if (!total) return;
	const scale = precise ? 10 : 1;
	return Math.min(100 * scale - 1, Math.floor((value / total) * 100 * scale)) / scale;
}

export function transferReadout(task: TransferTask, { t, n }: FileManagerI18n, sentBytes?: number) {
	const { bytes, speed, totalBytes, state } = task;
	const progressing = state === 'transferring';
	const finished = isTransferFinished(state);
	const archive = task.kind === 'compress' || task.kind === 'extract';
	const byEntries = archive && task.totalItems > 0;
	const index = unitIndex(Math.max(bytes, totalBytes ?? 0));
	const formatAmount = task.kind === 'upload' && progressing ? uploadReading : reading;
	const sent = formatAmount(bytes, index, n);
	const total = totalBytes === null || finished ? undefined : formatAmount(totalBytes, index, n);
	let amount: string | undefined;
	if (byEntries) {
		const processed = n(task.completedItems);
		amount = t('transferCenter.processedEntries', {
			count: finished ? processed : processed + ' / ' + n(task.totalItems),
		});
	} else if (bytes > 0 || (!archive && (progressing || state === 'completed')))
		amount = (total === undefined ? sent : sent + ' / ' + total) + ' ' + units[index];
	const rateIndex = unitIndex(speed);
	const rate =
		progressing && speed > 0 && !archive ? reading(speed, rateIndex, n) + ' ' + units[rateIndex] + '/s' : undefined;
	const remaining = rate && totalBytes !== null && totalBytes > bytes ? Math.ceil((totalBytes - bytes) / speed) : 0;
	let time: string | undefined;
	if (Number.isFinite(remaining) && remaining > 0) {
		if (remaining < 60) time = t('transferCenter.remaining', { seconds: n(remaining) });
		else if (remaining < 3600)
			time = t('transferCenter.remainingMinutes', { minutes: n(Math.ceil(remaining / 60)) });
		else time = t('transferCenter.remainingHours', { hours: n(Math.ceil(remaining / 3600)) });
	}
	const percent = byEntries
		? percentOf(task.completedItems, task.totalItems)
		: percentOf(bytes, totalBytes, task.kind === 'upload');
	const localIndex = unitIndex(sentBytes ?? 0);
	const local =
		progressing && task.kind === 'upload' && sentBytes !== undefined
			? uploadReading(sentBytes, localIndex, n) + ' ' + units[localIndex]
			: undefined;
	return { local, amount, archive, rate, time, progressing, percent: progressing ? percent : undefined };
}

export interface TransferFileNode {
	readonly key: string;
	readonly name: string;
	readonly children?: TransferFileNode[];
	readonly progress?: number;
}

function memberFileProgress(member: TransferTask, index: number) {
	if (member.state === 'completed') return 100;
	const reported = member.fileProgress?.[index];
	if (reported !== undefined) return reported;
	if (['queued', 'preparing', 'connecting'].includes(member.state)) return 0;
	if (member.paths.length === 1 && member.state === 'transferring')
		return percentOf(member.bytes, member.totalBytes, member.kind === 'upload');
	if ((member.kind === 'copy' || member.kind === 'move') && member.method === 'sftp') return 0;
}

function fileProgress(task: TransferTask, members: readonly TransferTask[], paths: ReadonlySet<string>) {
	const files = new Map<string, { total: number; count: number; known: boolean }>();
	if (isTransferFinished(task.state)) return files;
	for (const member of members) {
		if (member.archive) continue;
		for (const [index, path] of member.paths.entries()) {
			if (!paths.has(path)) continue;
			const percent = memberFileProgress(member, index);
			const value = files.get(path);
			if (value) {
				value.known &&= percent !== undefined;
				value.total += percent ?? 0;
				value.count++;
			} else files.set(path, { total: percent ?? 0, count: 1, known: percent !== undefined });
		}
	}
	return files;
}

function commonDirectory(paths: readonly string[]) {
	if (!paths.length || paths.some((path) => !path.startsWith('/'))) return '';
	const first = paths[0];
	let prefix = first.slice(0, first.replace(/\/+$/u, '').lastIndexOf('/') + 1);
	for (const path of paths) {
		while (prefix.length > 1 && (!path.startsWith(prefix) || path === prefix)) {
			prefix = prefix.slice(0, prefix.lastIndexOf('/', prefix.length - 2) + 1);
		}
		if (!prefix) break;
	}
	return prefix;
}

export function transferFileTree(
	paths: readonly string[],
	count: number,
	task: TransferTask,
	members: readonly TransferTask[],
) {
	const prefix = commonDirectory(paths);
	const visible = paths.slice(0, count);
	const progress = fileProgress(task, members, new Set(visible));
	const nodes: TransferFileNode[] = [];
	const directories = new Map<string, TransferFileNode[]>();
	for (const path of visible) {
		const parts = path.slice(prefix.length).split('/').filter(Boolean);
		if (!parts.length) parts.push(path);
		let parent = nodes;
		let key = '';
		for (const [index, name] of parts.entries()) {
			key += name + '/';
			if (index === parts.length - 1 && !path.endsWith('/')) {
				const row = progress.get(path);
				const percent = row?.known
					? Math.floor(row.total / row.count)
					: task.completedItems === 0 && ['queued', 'preparing', 'connecting'].includes(task.state)
						? 0
						: undefined;
				parent.push({ key: path, name, progress: percent });
				continue;
			}
			let children = directories.get(key);
			if (!children) {
				children = [];
				directories.set(key, children);
				parent.push({ key, name, children });
			}
			parent = children;
		}
	}
	return nodes;
}
