import { AsyncLocalStorage } from 'node:async_hooks';
import { createPrivateKey } from 'node:crypto';
import type { SshApi } from '@nexus-terminal/ssh/ssh-api';
import type { PluginAppApi } from 'nexus-terminal/node';
import { WriteQueue } from '../../../../shared/node/async/write-queue.mjs';
import {
	CredentialInputSchema,
	CredentialPatchSchema,
	PasswordSecretSchema,
	PrivateKeySecretSchema,
	type Credential,
	type CredentialInput,
	type CredentialMaterial,
	type CredentialPatch,
	type CredentialsSnapshot,
} from '../shared/credentials-types.js';
import { CredentialsStorage, materialContext, type StoredCredential } from './credentials-storage.js';

import type { CredentialErrorCode, CredentialReference, CredentialsApi } from './credentials-contract.js';

export class CredentialError extends Error {
	override readonly name = 'CredentialError';

	constructor(
		readonly code: CredentialErrorCode,
		options?: ErrorOptions,
	) {
		super(code, options);
	}
}

const cryptoOptions = { mode: 'local', context: materialContext } as const;

export class Credentials implements CredentialsApi {
	#revision = 0;
	readonly #writes = new WriteQueue();
	readonly #referenceCallback = new AsyncLocalStorage<{ active: boolean }>();

	readonly #storage: CredentialsStorage;
	readonly #crypto: PluginAppApi['crypto'];
	readonly #ssh: Pick<SshApi, 'parsePrivateKey'>;
	readonly #signal: AbortSignal;
	readonly #publish: (revision: number) => void;

	constructor(
		app: Pick<PluginAppApi, 'database' | 'crypto'>,
		ssh: Pick<SshApi, 'parsePrivateKey'>,
		signal: AbortSignal,
		publish: (revision: number) => void,
	) {
		this.#storage = new CredentialsStorage(app.database);
		this.#crypto = app.crypto;
		this.#ssh = ssh;
		this.#signal = signal;
		this.#publish = publish;
	}

	async list(): Promise<CredentialsSnapshot> {
		this.#signal.throwIfAborted();
		const revision = this.#revision;
		const items = await this.#storage.list();
		this.#signal.throwIfAborted();
		return { revision, items };
	}

	async get(id: string): Promise<Credential | undefined> {
		this.#signal.throwIfAborted();
		const value = await this.#storage.get(id);
		this.#signal.throwIfAborted();
		return value;
	}

	async resolve(id: string): Promise<CredentialMaterial> {
		const input = await this.#material(id);
		this.#signal.throwIfAborted();
		return this.#keyMaterial(input);
	}

	prepareForUse(input: CredentialInput): CredentialMaterial {
		this.#signal.throwIfAborted();
		const parsed = CredentialInputSchema.safeParse(input);
		if (!parsed.success) throw new CredentialError('CREDENTIALS_INVALID_REQUEST');
		return this.#keyMaterial(parsed.data);
	}

	create(input: CredentialInput, signal?: AbortSignal): Promise<Credential> {
		return this.#write(signal, async () => {
			const parsed = CredentialInputSchema.safeParse(input);
			if (!parsed.success) throw new CredentialError('CREDENTIALS_INVALID_REQUEST');
			const value = await this.#encode(parsed.data);
			this.#assertActive(signal);
			const created = await this.#storage.create(value);
			this.#changed();
			return created;
		});
	}

	update(id: string, patch: CredentialPatch, signal?: AbortSignal): Promise<Credential> {
		return this.#write(signal, async () => {
			const changes = CredentialPatchSchema.safeParse(patch);
			if (!changes.success) throw new CredentialError('CREDENTIALS_INVALID_REQUEST');
			const { name, username, type, password, privateKey, passphrase } = changes.data;
			if (password === undefined && privateKey === undefined && passphrase === undefined) {
				const current = await this.get(id);
				if (!current) throw new CredentialError('CREDENTIALS_NOT_FOUND');
				if (type && type !== current.type) throw new CredentialError('CREDENTIALS_INVALID_REQUEST');
				this.#assertActive(signal);
				const metadata = { name: name ?? current.name, username: username ?? current.username };
				if (metadata.name === current.name && metadata.username === current.username) return current;
				const updated = await this.#storage.update(id, metadata);
				this.#changed();
				return updated;
			}
			const old = await this.#material(id);
			const previous = type && type !== old.type ? { name: old.name, username: old.username } : old;
			const parsed = CredentialInputSchema.safeParse({ ...previous, ...changes.data });
			if (!parsed.success) throw new CredentialError('CREDENTIALS_INVALID_REQUEST');
			const value = await this.#encode(parsed.data);
			this.#assertActive(signal);
			const updated = await this.#storage.update(id, value);
			this.#changed();
			return updated;
		});
	}

	remove(id: string, signal?: AbortSignal): Promise<void> {
		return this.#write(signal, async () => {
			const lifetime = signal ? AbortSignal.any([this.#signal, signal]) : this.#signal;
			const result = await this.#storage.remove(id, lifetime);
			if (result === 'in-use') throw new CredentialError('CREDENTIALS_IN_USE');
			if (result === 'missing') throw new CredentialError('CREDENTIALS_NOT_FOUND');
			this.#changed();
		});
	}

	withReferences<T>(
		owner: string,
		references: readonly CredentialReference[],
		save: () => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		return this.#write(signal, async () => {
			if (new Set(references.map(({ key }) => key)).size !== references.length)
				throw new CredentialError('CREDENTIALS_INVALID_REQUEST');
			const lifetime = signal ? AbortSignal.any([this.#signal, signal]) : this.#signal;
			const inserted = await this.#storage.addReferences(owner, references, lifetime);
			if (!inserted) throw new CredentialError('CREDENTIALS_NOT_FOUND');

			// 提交前保留旧和新引用。跨插件写入中断时，缓存的引用最多过于保守。
			let result: T;
			const callback = { active: true };
			try {
				lifetime.throwIfAborted();
				result = await this.#referenceCallback.run(callback, save);
			} catch (cause) {
				await this.#storage.reconcileReferences(owner, inserted, false);
				throw cause;
			} finally {
				callback.active = false;
			}

			await this.#storage.reconcileReferences(owner, references, true);
			return result;
		});
	}

	assertWriteAllowed(): void {
		this.#signal.throwIfAborted();
		if (this.#referenceCallback.getStore()?.active) throw new CredentialError('CREDENTIALS_REENTRANT_WRITE');
	}

	#assertActive(signal?: AbortSignal): void {
		this.#signal.throwIfAborted();
		signal?.throwIfAborted();
	}

	#write<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
		try {
			this.#assertActive(signal);
			this.assertWriteAllowed();
		} catch (cause) {
			return Promise.reject(cause);
		}
		const lifetime = signal ? AbortSignal.any([this.#signal, signal]) : this.#signal;
		return this.#writes.run(lifetime, operation);
	}

	#changed(): void {
		const revision = ++this.#revision;
		if (!this.#signal.aborted) this.#publish(revision);
	}

	async #material(id: string): Promise<CredentialInput> {
		this.#signal.throwIfAborted();
		const row = await this.#storage.getMaterial(id);
		this.#signal.throwIfAborted();
		if (!row) throw new CredentialError('CREDENTIALS_NOT_FOUND');
		const clear = await this.#crypto.decrypt(row.material, cryptoOptions);
		if (clear.isErr()) throw new CredentialError('CREDENTIALS_OPERATION_FAILED', { cause: clear.error });
		try {
			this.#signal.throwIfAborted();
			const { name, username, type } = row;
			const metadata = { name, username };
			try {
				const secret: unknown = JSON.parse(new TextDecoder().decode(clear.value));
				if (type === 'password') return { ...metadata, type, ...PasswordSecretSchema.parse(secret) };
				if (type === 'privateKey') return { ...metadata, type, ...PrivateKeySecretSchema.parse(secret) };
				throw new CredentialError('CREDENTIALS_OPERATION_FAILED');
			} catch {
				throw new CredentialError('CREDENTIALS_OPERATION_FAILED');
			}
		} finally {
			clear.value.fill(0);
		}
	}

	#keyMaterial(input: CredentialInput): CredentialInput {
		if (input.type !== 'privateKey') return input;
		try {
			let { privateKey, passphrase } = input;
			if (/-----BEGIN (ENCRYPTED )?PRIVATE KEY-----/u.test(privateKey)) {
				const key = createPrivateKey({ key: privateKey, format: 'pem', passphrase: passphrase ?? undefined });
				if (key.asymmetricKeyType !== 'rsa' && key.asymmetricKeyType !== 'ec')
					throw new CredentialError('CREDENTIALS_KEY_TYPE_UNSUPPORTED');
				privateKey = key
					.export({ format: 'pem', type: key.asymmetricKeyType === 'rsa' ? 'pkcs1' : 'sec1' })
					.toString();
				passphrase = null;
			}
			this.#ssh.parsePrivateKey(privateKey, passphrase ?? undefined);
			return { ...input, privateKey, passphrase };
		} catch (cause) {
			if (cause instanceof CredentialError) throw cause;
			const code =
				cause instanceof Error && 'code' in cause && cause.code === 'SSH_PRIVATE_KEY_REQUIRED'
					? 'CREDENTIALS_PRIVATE_KEY_REQUIRED'
					: 'CREDENTIALS_KEY_INVALID';
			throw new CredentialError(code, { cause });
		}
	}

	async #encode(input: CredentialInput): Promise<StoredCredential> {
		this.#keyMaterial(input);
		const secret =
			input.type === 'password'
				? { password: input.password }
				: { privateKey: input.privateKey, passphrase: input.passphrase ?? undefined };
		const clear = new TextEncoder().encode(JSON.stringify(secret));
		try {
			const result = await this.#crypto.encrypt(clear, cryptoOptions);
			if (result.isErr()) throw new CredentialError('CREDENTIALS_OPERATION_FAILED', { cause: result.error });
			return {
				name: input.name,
				username: input.username,
				type: input.type,
				material: result.value,
				hasPassphrase: input.type === 'privateKey' && Boolean(input.passphrase),
			};
		} finally {
			clear.fill(0);
		}
	}
}
