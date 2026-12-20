import { groupByTags } from './group-by-tags.mjs';
import { parseQuickAddress } from './ssh-address.mjs';
import type { PluginModuleApi } from 'nexus-terminal/browser';
import type { Endpoint, NetworkApi } from './network-api.js';

// Display the supplied host verbatim. URL normalization would rewrite names and omit default ports.
function formatHost(host: string) {
	return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function formatAddress({ host, port }: Endpoint, username?: string) {
	const prefix = (username ? username + '@' : '') + formatHost(host);
	return { prefix, address: `${prefix}:${port}` };
}

const network: NetworkApi = {
	groupByTags,
	parseQuickAddress,
	formatHost,
	formatAddress,

	formatEndpoint: (endpoint) => formatAddress(endpoint).address,
};

export const activate: PluginModuleApi['activate'] = (context) => {
	context.provide('network', network);
	context.self.readiness.set({ state: 'ready' });
};
