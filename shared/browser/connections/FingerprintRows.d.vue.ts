import type { DefineComponent } from 'vue';

declare const FingerprintRows: DefineComponent<{
	rows: readonly { label: string; value: string }[];
	splitOctets?: boolean;
}>;

export default FingerprintRows;
