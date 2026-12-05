export interface ParsedQuickAddress {
	readonly host: string;
	readonly port?: number;
	readonly username?: string;
}

export function parseQuickAddress(raw: string, options?: { allowBareHost?: boolean }): ParsedQuickAddress | undefined;
