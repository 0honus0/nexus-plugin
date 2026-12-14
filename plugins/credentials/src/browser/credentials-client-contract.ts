import type { PluginViewApi } from 'nexus-terminal/browser';
import type { DefineSetupFnComponent, Ref } from 'vue';
import type { Credential as CredentialRecord, CredentialInput } from '../shared/credentials-types.js';

export type { CredentialInput } from '../shared/credentials-types.js';

export type Credential = Readonly<Pick<CredentialRecord, 'id' | 'name' | 'username' | 'type'>>;

export interface CredentialCreateOptions {
	readonly view?: PluginViewApi;
	readonly signal?: AbortSignal;
	readonly silent?: boolean;
}

export interface CredentialPickerProps {
	readonly view: PluginViewApi;
	readonly signal: AbortSignal;
	readonly types: readonly Credential['type'][];
	readonly currentId?: string;
}

export type CredentialPickerEvents = {
	finish: (item: Credential | undefined) => void;
};

export interface CredentialsClientApi {
	readonly items: Readonly<Ref<readonly Credential[]>>;
	readonly loaded: Readonly<Ref<boolean>>;
	refresh(signal?: AbortSignal): Promise<void>;
	/** Mount once per operation. Only an explicit choice or successful creation returns a summary. */
	readonly picker: DefineSetupFnComponent<CredentialPickerProps, CredentialPickerEvents>;
	create(input: CredentialInput, options?: CredentialCreateOptions): Promise<Credential>;
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/credentials': { readonly credentials: CredentialsClientApi };
	}
}
