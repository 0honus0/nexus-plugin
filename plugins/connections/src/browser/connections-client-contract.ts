import type { PluginViewApi, PluginWindowApi } from 'nexus-terminal/browser';
import type { DefineSetupFnComponent, Ref } from 'vue';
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

export interface ConnectionEditorProps {
	readonly connectionId: string;
	readonly view: PluginWindowApi;
	readonly signal?: AbortSignal;
}

export type ConnectionEditorEvents = {
	finish: (connection: Connection | undefined) => void;
};

export interface ConnectionsClientApi {
	/** 每次编辑挂载一个实例，保存返回更新后的连接，取消返回 undefined。 */
	readonly editor: DefineSetupFnComponent<ConnectionEditorProps, ConnectionEditorEvents>;
	readonly catalog: Readonly<Ref<ConnectionCatalog>>;
	readonly loaded: Readonly<Ref<boolean>>;
	refresh(signal?: AbortSignal): Promise<void>;
	create(input: ConnectionInput, options?: ConnectionCreateOptions): Promise<Connection>;
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/connections': { readonly connections: ConnectionsClientApi };
	}
}
