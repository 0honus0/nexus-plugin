import type { SessionInfo } from '../shared/workspace-types';

export function summarizeWorkspaceSessions(items: readonly SessionInfo[]) {
	const counts = { attached: 0, suspended: 0, disconnected: 0, transfers: 0 };
	let latest: SessionInfo | undefined;
	for (const item of items) {
		const state = item.terminal === 'lost' && item.state === 'attached' ? 'disconnected' : item.state;
		counts[state]++;
		if (state === 'attached' && (!latest || latest.createdAt < item.createdAt)) latest = item;
		counts.transfers += item.transfers;
	}
	return { ...counts, latestConnectedName: latest?.name };
}
