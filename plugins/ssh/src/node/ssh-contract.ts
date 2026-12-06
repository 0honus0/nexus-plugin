import type {
	ClientChannel,
	ConnectConfig,
	ExecOptions,
	ParsedKey,
	PseudoTtyOptions,
	SFTPWrapper,
	ShellOptions,
	VerifyCallback,
} from 'ssh2';

import type { SshErrorCode } from './ssh-error.js';

export type { SshErrorCode } from './ssh-error.js';

export type SshConnectionState =
	| { state: 'connected'; latencyMs?: number }
	| { state: 'closing' | 'closed' }
	| { state: 'failed'; code: SshErrorCode };

/** 保留 ssh2 的认证、算法与跳板选项。调用者明确提供主机校验策略。 */
export type SshConnectOptions = Omit<ConnectConfig, 'hostVerifier'> & {
	hostVerifier: NonNullable<ConnectConfig['hostVerifier']> | ((fingerprint: string, accept: VerifyCallback) => void);
	/** 取消会关闭本条连接及其通道。依赖消费者可传入 use 回调的 signal。 */
	signal?: AbortSignal;
};

export type SshShellOptions = ShellOptions & {
	/** false 不分配 PTY，省略时使用 ssh2 默认终端参数。 */
	pty?: PseudoTtyOptions | false;
};

export interface SshApi {
	/** 每次认证成功交付一条独立连接。传入 sock 时，将该跳板通道交给本次连接管理。 */
	connect(options: SshConnectOptions): Promise<SshConnectionApi>;
	/** 校验私钥格式及口令并返回单个解析后的私钥。 */
	parsePrivateKey(key: string | Buffer, passphrase?: string | Buffer): ParsedKey;
}

export interface SshConnectionApi {
	readonly id: string;

	/** 当前连接状态，连接预热后可读到最近一次 SSH 保活往返耗时。 */
	getState(): Readonly<SshConnectionState>;

	/** 观察连接生命周期。关闭后自动释放订阅。 */
	onStateChange(listener: (state: Readonly<SshConnectionState>) => void): () => void;

	/** 返回原生双向通道，支持 stderr、exit 和 setWindow。用完后可单独关闭。 */
	shell(options?: SshShellOptions): Promise<ClientChannel>;

	/** close 事件携带退出码或信号，也适用于在返回通道前已结束的短命令。 */
	exec(command: string, options?: ExecOptions): Promise<ClientChannel>;

	/** SFTP 客户端用完后可调用 end 单独关闭。 */
	sftp(): Promise<SFTPWrapper>;

	/** 返回 TCP 转发通道，也可作为下一次 connect 的 sock。 */
	forwardOut(
		sourceAddress: string,
		sourcePort: number,
		targetAddress: string,
		targetPort: number,
	): Promise<ClientChannel>;

	/** 幂等断开连接，等待底层确认关闭。 */
	close(): Promise<void>;
}

declare module 'nexus-terminal/node' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/ssh': { readonly ssh: SshApi };
	}
}
