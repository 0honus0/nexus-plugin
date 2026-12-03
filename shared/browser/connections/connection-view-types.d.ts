import type { Ref } from 'vue';

export interface ConnectionViewText {
	readonly language: Readonly<Ref<string>>;
	t(key: string, params?: Record<string, string | number>): string;
	n(value: number): string;
}

export interface HostConfirmation {
	readonly fingerprint: string;
	readonly previousFingerprint?: string;
	readonly jump?: { readonly connectionId: string; readonly host: string; readonly port: number };
}
