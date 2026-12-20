import type {} from 'nexus-terminal/browser';

export interface Endpoint {
	readonly host: string;
	readonly port: number;
}

export interface NetworkApi {
	groupByTags<Item>(
		items: readonly Item[],
		tagsOf: (item: Item) => readonly string[],
	): ReadonlyMap<string, readonly Item[]>;
	parseQuickAddress(
		raw: string,
		options?: { allowBareHost?: boolean },
	): { host: string; port?: number; username?: string } | undefined;
	formatHost(host: string): string;
	formatEndpoint(endpoint: Endpoint): string;
	formatAddress(endpoint: Endpoint, username?: string): { prefix: string; address: string };
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/utils': { readonly network: NetworkApi };
	}
}
