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

function percentOf(task: TransferTask) {
	return task.totalBytes ? Math.min(99, Math.floor((task.bytes / task.totalBytes) * 100)) : undefined;
}

export function transferReadout(task: TransferTask, { t, n }: FileManagerI18n) {
	const { bytes, speed, totalBytes, state } = task;
	const progressing = state === 'transferring';
	const finished = isTransferFinished(state);
	const index = unitIndex(Math.max(bytes, totalBytes ?? 0));
	const sent = reading(bytes, index, n);
	const total = totalBytes === null || finished ? undefined : reading(totalBytes, index, n);
	const amount =
		progressing || bytes > 0 || state === 'completed'
			? (total === undefined ? sent : sent + ' / ' + total) + ' ' + units[index]
			: undefined;
	const rateIndex = unitIndex(speed);
	const rate =
		progressing && speed > 0 && task.kind !== 'compress'
			? reading(speed, rateIndex, n) + ' ' + units[rateIndex] + '/s'
			: undefined;
	const remaining = rate && totalBytes !== null && totalBytes > bytes ? Math.ceil((totalBytes - bytes) / speed) : 0;
	let time: string | undefined;
	if (Number.isFinite(remaining) && remaining > 0) {
		if (remaining < 60) time = t('transferCenter.remaining', { seconds: n(remaining) });
		else if (remaining < 3600)
			time = t('transferCenter.remainingMinutes', { minutes: n(Math.ceil(remaining / 60)) });
		else time = t('transferCenter.remainingHours', { hours: n(Math.ceil(remaining / 3600)) });
	}
	return { amount, rate, time, progressing, percent: progressing ? percentOf(task) : undefined };
}

export interface TransferFileNode {
	readonly key: string;
	readonly name: string;
	readonly children?: TransferFileNode[];
	readonly progress?: number;
}

function fileProgress(task: TransferTask, path: string, members: readonly TransferTask[]) {
	if (isTransferFinished(task.state)) return;
	const matching = members.filter(
		(member) => member.paths.length === 1 && member.paths[0] === path && !member.archive,
	);
	if (matching.length === 1) {
		const [member] = matching;
		if (member.state === 'completed') return 100;
		if (['queued', 'preparing', 'connecting'].includes(member.state)) return 0;
		if (member.state === 'transferring') return percentOf(member);
	}
	if (task.completedItems === 0 && ['queued', 'preparing', 'connecting'].includes(task.state)) return 0;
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
	const nodes: TransferFileNode[] = [];
	const directories = new Map<string, TransferFileNode[]>();
	for (const path of paths.slice(0, count)) {
		const parts = path.slice(prefix.length).split('/').filter(Boolean);
		if (!parts.length) parts.push(path);
		let parent = nodes;
		let key = '';
		for (const [index, name] of parts.entries()) {
			key += name + '/';
			if (index === parts.length - 1 && !path.endsWith('/')) {
				parent.push({ key: path, name, progress: fileProgress(task, path, members) });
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
