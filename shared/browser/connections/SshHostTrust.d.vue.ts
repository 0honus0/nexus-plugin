import type { DefineComponent } from 'vue';
import type { ConnectionViewText, HostConfirmation } from './connection-view-types.js';

declare const SshHostTrust: DefineComponent<{
	host?: HostConfirmation;
	busy?: boolean;
	i18n: ConnectionViewText;
	onConfirm?: () => void;
	onCancel?: () => void;
}>;

export default SshHostTrust;
