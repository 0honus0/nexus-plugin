import type { SshConnectionApi } from '@nexus-terminal/ssh/ssh-api';
import type { PluginScopeApi } from 'nexus-terminal/node';
import type { RemoteToolsApi, RemoteToolsSessionApi } from './remote-tools-contract.js';
import { RemoteToolsSession } from './remote-tools-session.js';
import { RemoteToolsError } from './remote-tools-error.js';

/** SSH 和 Remote Tools 的依赖绑定都由宿主管理。 */
export class RemoteTools implements RemoteToolsApi {
	constructor(private readonly provider: PluginScopeApi) {}

	bind(connection: SshConnectionApi, scope: PluginScopeApi): RemoteToolsSessionApi {
		if (this.provider.signal.aborted || scope.signal.aborted || connection.getState().state !== 'connected')
			throw new RemoteToolsError('REMOTE_TOOLS_EXEC_DISPOSED');

		const session = new RemoteToolsSession(connection, AbortSignal.any([this.provider.signal, scope.signal]));

		const stop = () => session.close();

		const unregister = this.provider.onDispose(stop);
		const unregisterOwner = scope.onDispose(stop);
		session.onClosed(() => {
			unregisterOwner();
			unregister();
		});
		return session;
	}
}
