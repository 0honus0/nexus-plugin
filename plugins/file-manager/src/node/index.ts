import type { PluginModuleApi } from 'nexus-terminal/node';
import type {} from '@nexus-terminal/connections/connections-api';
import type {} from '@nexus-terminal/credentials/credentials-api';
import type {} from '@nexus-terminal/remote-tools/remote-tools-api';
import { FileManagerService } from './file-manager-service.js';
import { FileManagerStorage } from './file-manager-storage.js';
import { registerFileSessionHttp } from './file-session-http.js';
import { registerFilePreferencesHttp } from './file-preferences-http.js';
import { registerWorkspaceFilesHttp } from './workspace-file-http.js';
import { registerWorkspacePathHistoryHttp } from './workspace-path-history-http.js';

export { backup, migrations } from './file-manager-storage.js';

export const activate: PluginModuleApi['activate'] = (context) => {
	const { database, http, log, ws } = context.app;
	context.use(
		{
			connections: ['@nexus-terminal/connections', 'connections'],
			credentials: ['@nexus-terminal/credentials', 'credentials'],
			tools: ['@nexus-terminal/remote-tools', 'remoteTools'],
		},
		(scope) => {
			const { connections, credentials, tools } = scope.plugin;
			const service = new FileManagerService(connections, credentials, tools, scope.signal, log);
			const storage = new FileManagerStorage(database);
			scope.onDispose(() => service.dispose());
			registerFileSessionHttp(http, service, log, scope);
			registerWorkspaceFilesHttp(http, service, log, scope);
			registerWorkspacePathHistoryHttp(http, storage, log, scope);
			registerFilePreferencesHttp(http, storage, log, scope);
			ws.register({
				path: '/file-session',
				lifetime: scope,
				maxPayload: 1024,

				handler(socket, { query }) {
					const id = query.get('sessionId');
					try {
						if (!id) return socket.close(1008);
						service.attach(id, socket);
					} catch {
						socket.close(1008);
					}
				},
			});
			ws.register({
				path: '/transfers',
				lifetime: scope,
				maxPayload: 1024,

				handler(socket) {
					const send = (event: unknown) => {
						if (socket.readyState !== 1) return;
						if (socket.bufferedAmount > 256 * 1024) socket.close(1013);
						else socket.send(JSON.stringify(event));
					};

					const unsubscribe = service.transfers.subscribe(send);
					socket.once('close', unsubscribe);
					send({ type: 'snapshot', tasks: service.transfers.list() });
				},
			});
			context.self.readiness.set({ state: 'ready' });
		},
	);
};
