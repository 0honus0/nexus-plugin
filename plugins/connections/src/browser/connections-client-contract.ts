import type { PluginViewApi, PluginWindowApi } from 'nexus-terminal/browser';
import type { DefineSetupFnComponent, Ref } from 'vue';
import type { CredentialInput } from '@nexus-terminal/credentials/credentials-client-api';
import type { HostConfirmation, HostTrust } from '../shared/ssh-host-trust.js';
import type { ConnectionInput, ConnectionType } from '../shared/connection-types.js';

/** Summary for choosing a saved connection. Route and credential details stay in the editor. */
export interface Connection {
	readonly id: string;
	readonly type: ConnectionType;
	readonly name: string;
	readonly host: string;
	readonly port: number;
	readonly tags: readonly string[];
	readonly updatedAt: number;
	/** ID to edit before connecting, or null when no repair is known to be necessary. */
	readonly credentialTarget: string | null;
}

export interface ConnectionCatalog {
	readonly connections: readonly Connection[];
}

export type NewConnection = Pick<
	ConnectionInput,
	'type' | 'name' | 'host' | 'port' | 'credentialId' | 'username' | 'domain'
>;

export interface ConnectionCreateOptions {
	readonly inlineCredential?: CredentialInput;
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
	/** 合并本次明确确认的指纹，保留先前确认的跳板。 */
	acceptHost(trust: HostTrust, host: HostConfirmation): HostTrust;
	/** 每次编辑挂载一个实例，保存返回更新后的连接，取消返回 undefined。 */
	readonly editor: DefineSetupFnComponent<ConnectionEditorProps, ConnectionEditorEvents>;
	readonly catalog: Readonly<Ref<ConnectionCatalog>>;
	readonly loaded: Readonly<Ref<boolean>>;
	refresh(signal?: AbortSignal): Promise<void>;
	/** An unconfirmed inline creation returns undefined after reporting and requesting a catalog refresh. Do not replay it. */
	create(input: NewConnection, options?: ConnectionCreateOptions): Promise<Connection | undefined>;
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/connections': { readonly connections: ConnectionsClientApi };
	}
}
