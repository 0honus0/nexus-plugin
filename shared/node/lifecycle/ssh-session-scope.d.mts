import type { PluginScopeApi } from 'nexus-terminal/node';

export class SshSessionScope implements PluginScopeApi {
	readonly signal: AbortSignal;
	onDispose(cleanup: () => void | Promise<void>): () => void;
	close(): Promise<void>;
}
