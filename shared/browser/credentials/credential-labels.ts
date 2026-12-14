import type { Credential } from '@nexus-terminal/credentials/credentials-client-api';

/** Show an ID suffix only when the visible name, username and method are all identical. */
export function credentialLabels(items: readonly Credential[]) {
	const groups = new Map<string, Credential[]>();
	for (const item of items) {
		const key = JSON.stringify([item.name, item.username, item.type]);
		const group = groups.get(key);
		if (group) group.push(item);
		else groups.set(key, [item]);
	}
	const labels = new Map<string, string>();
	for (const group of groups.values()) {
		if (group.length < 2) continue;
		const short = new Set(group.map((item) => item.id.slice(-8))).size === group.length;
		for (const item of group) labels.set(item.id, item.name + ' · ' + (short ? item.id.slice(-8) : item.id));
	}
	return labels;
}
