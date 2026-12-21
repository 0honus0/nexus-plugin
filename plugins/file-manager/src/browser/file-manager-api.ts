import type { DefineSetupFnComponent, Ref } from 'vue';
import type { PluginScopeApi, PluginWindowApi } from 'nexus-terminal/browser';

import type { ToolbarLayout } from '../shared/file-preferences-types.js';

export type { ToolbarLayout };

export interface FileTerminalDirectoryApi {
	read(signal: AbortSignal): Promise<string>;
	change(path: string, signal: AbortSignal): Promise<void>;
}

export interface FileManagerPanelProps {
	/** Must match the key passed to openSession on this window. */
	readonly ownerId: string;
	readonly active: boolean;
	readonly filesOnly?: boolean;
	/** The caller owns order and visibility. Omit to use panel defaults. */
	readonly toolbar?: ToolbarLayout;
	readonly editing?: boolean;
	/** Use a denser toolbar for a panel presented in a sheet on a small screen. */
	readonly sheet?: boolean;
	readonly scale?: number;
	readonly terminalDirectory?: FileTerminalDirectoryApi;
}

export type FileManagerPanelEvents = {
	scale: (value: number) => void;
	'update:toolbar': (value: ToolbarLayout) => void;
};

export interface FileTransferCenterProps {
	readonly narrow: boolean;
}

export interface TerminalFileTarget {
	readonly connectionId: string;
	readonly endpoint: {
		readonly host: string;
		readonly port: number;
		readonly fingerprint: string;
		readonly binding: string;
	};
}

export interface FileManagerWindowApi {
	readonly panel: DefineSetupFnComponent<FileManagerPanelProps, FileManagerPanelEvents>;
	readonly transferCenter: DefineSetupFnComponent<FileTransferCenterProps>;
	readonly activeTransfers: Readonly<Ref<number>>;
	readonly transfersOpen: Readonly<Ref<boolean>>;
	readonly confirmDeletion: Readonly<Ref<boolean>>;
	readonly preferencesLoaded: Readonly<Ref<boolean>>;
	setConfirmDeletion(value: boolean): Promise<void>;
	toggleTransfers(): void;
	hideTransfers(): void;
	/** Read the pending file work for one owner or for the entire bound window. */
	hasPendingOperations(ownerId?: string): boolean;
	/** Focus an unsaved document and veto release, or hold editing while the close is pending. */
	prepareClose(ownerId: string, attempt: AbortSignal): boolean;
	/** Return the binding pinned on first open, including on remount. An inactive scope has no binding. */
	openSession(ownerId: string, target: TerminalFileTarget): string | undefined;
	closeSession(ownerId: string): Promise<void>;
}

export interface FileManagerApi {
	/** Bind to the consumer's service scope. A standalone window passes its own view as the owner. */
	bindWindow(view: PluginWindowApi, owner: PluginScopeApi): FileManagerWindowApi;
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/file-manager': { readonly files: FileManagerApi };
	}
}
