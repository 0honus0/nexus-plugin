import type { DefineComponent } from 'vue';
import type { PluginWindowApi } from 'nexus-terminal/browser';
import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
import type { ConnectionViewText } from './connection-view-types.js';

declare const CreateSshConnection: DefineComponent<{
	open: boolean;
	connections?: ConnectionsClientApi;
	credentials?: CredentialsClientApi;
	view: PluginWindowApi;
	i18n: ConnectionViewText;
	report: (cause: unknown) => void;
	onCreated?: (connection: Connection, connectNow: boolean) => void;
	'onUpdate:open'?: (open: boolean) => void;
}>;

export default CreateSshConnection;
