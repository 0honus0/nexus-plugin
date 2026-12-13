import type { Connection } from '../shared/connection-types';

export function suggestedConnectionName(value: string, suffix = ''): string {
	// Match the form's UTF-16 limit without splitting a surrogate pair.
	return value.slice(0, 120 - suffix.length).replace(/[\uD800-\uDBFF]$/u, '') + suffix;
}

export function connectionEndpoint(item: Pick<Connection, 'host' | 'port'>) {
	const host = item.host.includes(':') && !item.host.startsWith('[') ? `[${item.host}]` : item.host;
	return `${host}:${item.port}`;
}

export function connectionAddress(item: Pick<Connection, 'host' | 'port' | 'username'>) {
	return `${item.username ? item.username + '@' : ''}${connectionEndpoint(item)}`;
}
