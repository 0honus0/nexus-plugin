import type { DefineComponent } from 'vue';
import type { IdentityRow } from './connection-view-types.js';

declare const FingerprintRows: DefineComponent<{
	rows: readonly IdentityRow[];
}>;

export default FingerprintRows;
