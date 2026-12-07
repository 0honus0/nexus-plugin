import type { Ref } from 'vue';

export interface ConnectionViewText {
	readonly language: Readonly<Ref<string>>;
	t(key: string, params?: Record<string, string | number>): string;
	n(value: number): string;
}

export interface ServerAddress {
	readonly host: string;
	readonly port: number;
}

export interface IdentityRow {
	readonly label: string;
	readonly value: string;
}

export interface ServerIdentityDialogProps {
	readonly open: boolean;
	readonly title: string;
	readonly closeLabel: string;
	readonly address?: ServerAddress & { readonly label: string };
	readonly fingerprints: readonly IdentityRow[];
	readonly warning?: string;
	readonly hint?: string;
	readonly details?: { readonly label: string; readonly rows: readonly IdentityRow[] };
	readonly closeDisabled?: boolean;
	readonly closeOnInteractOutside?: boolean;
}

export interface HostConfirmation {
	readonly fingerprint: string;
	readonly previousFingerprint?: string;
	readonly address?: ServerAddress;
	readonly jump?: ServerAddress & { readonly connectionId: string };
}
