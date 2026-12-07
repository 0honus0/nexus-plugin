import type { DefineComponent } from 'vue';
import type { ServerIdentityDialogProps } from './connection-view-types.js';

declare const ServerIdentityDialog: DefineComponent<ServerIdentityDialogProps & { onCancel?: () => void }>;

export default ServerIdentityDialog;
