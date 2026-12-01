import type { SshConnectOptions, SshConnectionApi } from '@nexus-terminal/ssh/ssh-api';
import type { Connection, ConnectionCatalog, ConnectionInput } from '../shared/connection-types.js';

export type { Connection, ConnectionCatalog, ConnectionInput } from '../shared/connection-types.js';

export type { SshRoute } from '../shared/ssh-route-types.js';

/** 服务失败可通过 code 分支，拨号错误还提供 stage 和目标信息。 */
export type { ConnectionDialError, ConnectionError, ConnectionErrorCode } from './connections-errors.js';

export interface ConnectionSshDialOptions extends Pick<
	SshConnectOptions,
	'keepaliveInterval' | 'keepaliveCountMax' | 'readyTimeout' | 'signal'
> {
	readonly hostVerifier: (key: Buffer) => boolean;
	readonly jumpHostFingerprints?: Readonly<Record<string, string>>;
}

export interface ConnectionSshDialResult {
	readonly connection: SshConnectionApi;
	readonly username: string;
}

/** 会话由消费者管理，Connections 可提供带路由的 SSH 传输。 */
export interface ConnectionsApi {
	list(): Promise<ConnectionCatalog>;
	get(id: string): Promise<Connection | undefined>;
	dialSsh(connection: Connection, options: ConnectionSshDialOptions): Promise<ConnectionSshDialResult>;
	create(input: ConnectionInput, signal?: AbortSignal): Promise<Connection>;
	update(id: string, input: ConnectionInput, signal?: AbortSignal): Promise<Connection>;
	remove(id: string, signal?: AbortSignal): Promise<void>;
	removeTag(id: string, signal?: AbortSignal): Promise<void>;
}

declare module 'nexus-terminal/node' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/connections': { readonly connections: ConnectionsApi };
	}
}
