import type { Component, Ref } from 'vue';
import type { PluginScopeApi, PluginWindowApi } from 'nexus-terminal/browser';

export interface FileTerminalDirectoryApi {
	read(signal: AbortSignal): Promise<string>;
	change(path: string, signal: AbortSignal): Promise<void>;
}

export interface FileManagerWindowApi {
	readonly panel: Component;
	readonly transferCenter: Component;
	readonly activeTransfers: Readonly<Ref<number>>;
	readonly transfersOpen: Readonly<Ref<boolean>>;
	readonly confirmDeletion: Readonly<Ref<boolean>>;
	readonly preferencesLoaded: Readonly<Ref<boolean>>;
	setConfirmDeletion(value: boolean): Promise<void>;
	toggleTransfers(): void;
	hideTransfers(): void;
	/** Read the pending file work for one owner or for the entire bound window. */
	hasPendingOperations(ownerId?: string): boolean;
	openSession(ownerId: string, connectionId: string): void;
	closeSession(ownerId: string): Promise<void>;
}

export interface FileManagerApi {
	/** A consumer passes the scope of its service binding. A standalone window owns its own binding. */
	bindWindow(view: PluginWindowApi, owner?: PluginScopeApi): FileManagerWindowApi;
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/file-manager': { readonly files: FileManagerApi };
	}
}
