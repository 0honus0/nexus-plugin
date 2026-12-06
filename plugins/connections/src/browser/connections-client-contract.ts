import type { PluginViewApi } from 'nexus-terminal/browser';
import type { Ref } from 'vue';
import type { Connection, ConnectionCatalog, ConnectionInput } from '../shared/connection-types.js';

export type {
	Connection,
	ConnectionCatalog,
	ConnectionInput,
	ConnectionType,
	Tag,
} from '../shared/connection-types.js';

export interface ConnectionCreateOptions {
	readonly view?: PluginViewApi;
	readonly signal?: AbortSignal;
}

export interface ConnectionsClientApi {
	readonly catalog: Readonly<Ref<ConnectionCatalog>>;
	readonly loaded: Readonly<Ref<boolean>>;
	refresh(signal?: AbortSignal): Promise<void>;
	openEditor(connectionId: string, signal: AbortSignal): Promise<void>;
	create(input: ConnectionInput, options?: ConnectionCreateOptions): Promise<Connection>;
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/connections': { readonly connections: ConnectionsClientApi };
	}
}
