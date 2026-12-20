import type { NetworkApi } from '@nexus-terminal/utils/network-api';
import type { SessionInfo } from '../shared/workspace-types';

export interface SuspendedSessionRow {
	session: SessionInfo;
	address: string;
	ordinal?: number;
	actionName: string;
}

/** Use the complete, creation-ordered list before hiding open tabs or applying search. */
export function suspendedSessionRows(
	sessions: readonly SessionInfo[],
	formatEndpoint: NetworkApi['formatEndpoint'],
): SuspendedSessionRow[] {
	const names = new Map<string, number>();
	const endpoints = new Map<string, SuspendedSessionRow[]>();
	const rows = sessions.map((session): SuspendedSessionRow => {
		const { name, endpoint } = session;
		const address = formatEndpoint(endpoint);
		const row = { session, address, actionName: name };
		names.set(name, (names.get(name) ?? 0) + 1);
		const key = JSON.stringify([name, address]);
		const group = endpoints.get(key);
		if (group) group.push(row);
		else endpoints.set(key, [row]);
		return row;
	});
	for (const group of endpoints.values()) {
		for (const [index, row] of group.entries()) {
			if (names.get(row.session.name) === 1) continue;
			if (group.length > 1) {
				row.ordinal = index + 1;
				row.actionName += ' · ' + row.ordinal;
			}
			row.actionName += ' · ' + row.address;
		}
	}
	return rows;
}

export function suspendedActions(session: SessionInfo, owned: boolean) {
	const lost = session.terminal !== 'running';
	const suspended = session.state === 'suspended';
	return {
		lost,
		canResume: !lost && (suspended || owned),
		canClose: suspended && !owned,
		state: lost ? 'lost' : session.state,
		label: lost ? 'suspendedSession.lost' : suspended ? 'suspendedSshSession' : 'suspendedSession.' + session.state,
		openLabel: suspended ? 'resume' : 'suspendedSession.openSession',
		closeLabel: lost ? 'suspendedSession.removeRecord' : 'closeSession',
		closeHint: lost ? 'suspendedSession.removeHint' : 'closeSuspendedHint',
	};
}
