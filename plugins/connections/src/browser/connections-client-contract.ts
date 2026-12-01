import type { PluginViewApi } from 'nexus-terminal/browser';
import type { Ref } from 'vue';
import type { ConnectionTestInput } from '../shared/connection-http-types.js';
import type {
	Connection,
	ConnectionCatalog,
	ConnectionEditorRequest,
	ConnectionInput,
} from '../shared/connection-types.js';
import type { ConnectionTestResult } from '../shared/ssh-route-types.js';

export type {
	Connection,
	ConnectionCatalog,
	ConnectionInput,
	ConnectionEditorRequest,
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
	readonly desktopAvailable: Readonly<Ref<boolean>>;
	refresh(signal?: AbortSignal): Promise<void>;
	openManager(): void;
	openDesktop(id: string): void;
	registerDesktopOpener(open: (id: string) => void): () => void;
	openEditor(request: ConnectionEditorRequest, signal?: AbortSignal): Promise<void>;
	create(input: ConnectionInput, options?: ConnectionCreateOptions): Promise<Connection>;
	testConnection(input: ConnectionTestInput, options?: ConnectionCreateOptions): Promise<ConnectionTestResult>;
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/connections': { readonly connections: ConnectionsClientApi };
	}
}
