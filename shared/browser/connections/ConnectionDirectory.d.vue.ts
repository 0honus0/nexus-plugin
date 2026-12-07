import type { DefineComponent } from 'vue';
import type { Connection } from '@nexus-terminal/connections/connections-client-api';
import type { ConnectionViewText } from './connection-view-types.js';

declare const ConnectionDirectory: DefineComponent<{
	connections: Connection[];
	connectionsAvailable: boolean;
	connectionsLoaded: boolean;
	connectionsReadFailed: boolean;
	connectionsStarting: boolean;
	offline: boolean;
	connecting: boolean;
	selected: string;
	filesOnly?: boolean;
	i18n: ConnectionViewText;
	onConnect?: (id: string) => void;
	onCancel?: () => void;
	onCreate?: () => void;
}>;

export default ConnectionDirectory;
