import type { PluginBrowserLogApi } from 'nexus-terminal/browser';

export function readWithRetry(
	log: PluginBrowserLogApi,
	signal: AbortSignal,
	code: string,
	read: () => Promise<void>,
): Promise<void>;
