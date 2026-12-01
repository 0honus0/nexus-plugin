import type {
	Credential,
	CredentialInput,
	CredentialMaterial,
	CredentialPatch,
	CredentialsSnapshot,
} from '../shared/credentials-types.js';

export type CredentialErrorCode =
	| 'CREDENTIALS_INVALID_REQUEST'
	| 'CREDENTIALS_NOT_FOUND'
	| 'CREDENTIALS_IN_USE'
	| 'CREDENTIALS_REENTRANT_WRITE'
	| 'CREDENTIALS_KEY_INVALID'
	| 'CREDENTIALS_PRIVATE_KEY_REQUIRED'
	| 'CREDENTIALS_KEY_TYPE_UNSUPPORTED'
	| 'CREDENTIALS_OPERATION_FAILED';

/** 服务失败是带稳定 code 的 Error。 */
export interface CredentialError extends Error {
	readonly name: 'CredentialError';
	readonly code: CredentialErrorCode;
}

export type {
	Credential,
	CredentialInput,
	CredentialPatch,
	CredentialMaterial,
	CredentialsSnapshot,
} from '../shared/credentials-types.js';

export interface CredentialReference {
	readonly key: string;
	readonly credentialId: string | null;
}

export interface CredentialsApi {
	list(): Promise<CredentialsSnapshot>;
	get(id: string): Promise<Credential | undefined>;
	create(input: CredentialInput, signal?: AbortSignal): Promise<Credential>;
	update(id: string, patch: CredentialPatch, signal?: AbortSignal): Promise<Credential>;
	remove(id: string, signal?: AbortSignal): Promise<void>;

	/** 只供声明依赖的后端插件在使用时解密。 */
	resolve(id: string): Promise<CredentialMaterial>;

	/** 校验并准备临时凭据，不写入数据库。 */
	prepareForUse(input: CredentialInput): CredentialMaterial;

	/** 串行保护引用。save 可写入调用方自己的数据和读取凭据，须避免依赖本凭据队列的写入。 */
	withReferences<T>(
		owner: string,
		references: readonly CredentialReference[],
		save: () => Promise<T>,
		signal?: AbortSignal,
	): Promise<T>;

	/** 委托写入凭据的服务可在进入自己的队列前检查，避免反向等待。回调重入抛出 CREDENTIALS_REENTRANT_WRITE。 */
	assertWriteAllowed(): void;
}

declare module 'nexus-terminal/node' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/credentials': { readonly credentials: CredentialsApi };
	}
}
