import type { PluginViewApi } from 'nexus-terminal/browser';
import type { Ref } from 'vue';
import type { Credential, CredentialInput } from '../shared/credentials-types.js';

export type { Credential, CredentialInput, CredentialPatch } from '../shared/credentials-types.js';

export interface CredentialCreateOptions {
	readonly view?: PluginViewApi;
	readonly signal?: AbortSignal;
	readonly silent?: boolean;
}

export interface CredentialsClientApi {
	readonly items: Readonly<Ref<readonly Credential[]>>;
	readonly loaded: Readonly<Ref<boolean>>;
	refresh(signal?: AbortSignal): Promise<void>;
	openManager(): void;
	create(input: CredentialInput, options?: CredentialCreateOptions): Promise<Credential>;
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/credentials': { readonly credentials: CredentialsClientApi };
	}
}
