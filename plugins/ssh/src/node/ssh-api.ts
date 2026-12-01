import { addAbortListener } from 'node:events';
import type { PluginLogApi } from 'nexus-terminal/node';
import ssh2 from 'ssh2';
import { SshConnection } from './ssh-connection.js';
import { SshError } from './ssh-error.js';

import type { SshApi, SshConnectOptions } from './ssh-contract.js';

/** 宿主登记的 SSH 服务，跟踪本次激活期间创建的所有连接。 */
export class Ssh implements SshApi {
	readonly #connections = new Set<SshConnection>();
	readonly #abortSubscription: Disposable | undefined;
	#closing?: Promise<void>;

	constructor(
		private readonly signal: AbortSignal,
		private readonly log: PluginLogApi,
	) {
		if (!signal.aborted) this.#abortSubscription = addAbortListener(signal, () => void this.close());
	}

	async connect(options: SshConnectOptions) {
		this.#assertOpen();
		if (typeof options?.hostVerifier !== 'function') throw new SshError('SSH_INVALID_OPTIONS');
		if (options.signal?.aborted) throw new SshError('SSH_OPERATION_CANCELLED');

		const connection = new SshConnection(this.log, () => this.#connections.delete(connection));
		this.#connections.add(connection);
		return connection.connect(options, this.signal);
	}

	parsePrivateKey(key: string | Buffer, passphrase?: string | Buffer) {
		this.#assertOpen();
		const parsed = ssh2.utils.parseKey(key, passphrase);
		if (parsed instanceof Error) throw new SshError('SSH_PRIVATE_KEY_INVALID', { cause: parsed });

		const keys = Array.isArray(parsed) ? parsed : [parsed];
		if (keys.length !== 1 || !keys[0].isPrivateKey()) throw new SshError('SSH_PRIVATE_KEY_REQUIRED');
		return keys[0];
	}

	close(): Promise<void> {
		// 缓存清理任务后再通知连接。状态订阅者可能在通知期间再次调用 close。
		return (this.#closing ??= Promise.resolve().then(async () => {
			this.#abortSubscription?.[Symbol.dispose]();
			await Promise.all([...this.#connections].map((connection) => connection.close()));
		}));
	}

	#assertOpen(): void {
		if (this.signal.aborted || this.#closing) throw new SshError('SSH_PLUGIN_STOPPED');
	}
}
