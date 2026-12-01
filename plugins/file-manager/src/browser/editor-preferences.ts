import { readonly, shallowRef } from 'vue';

export interface EditorSettings {
	tabScope: 'shared' | 'session';
	wideFontSize: number;
	narrowFontSize: number;
	fontFamily: string;
}

const storageKey = 'nexus-terminal:file-manager:editor-settings';

function fontSize(value: unknown, fallback: number) {
	return typeof value === 'number' && Number.isInteger(value) && value >= 8 && value <= 40 ? value : fallback;
}

function settings(value: unknown): EditorSettings {
	const input = value && typeof value === 'object' ? (value as Partial<EditorSettings>) : {};
	return {
		tabScope: input.tabScope === 'session' ? 'session' : 'shared',
		wideFontSize: fontSize(input.wideFontSize, 14),
		narrowFontSize: fontSize(input.narrowFontSize, 16),
		fontFamily: typeof input.fontFamily === 'string' ? input.fontFamily.trim().slice(0, 240) : '',
	};
}

export class EditorPreferences {
	readonly #settings = shallowRef<EditorSettings>(settings(undefined));
	readonly value = readonly(this.#settings);

	constructor() {
		try {
			this.#settings.value = settings(JSON.parse(localStorage.getItem(storageKey) ?? 'null'));
		} catch {
			// The editor remains usable when browser storage is unavailable.
		}
	}

	update(patch: Partial<EditorSettings>) {
		const next = settings({ ...this.#settings.value, ...patch });
		this.#settings.value = next;
		try {
			localStorage.setItem(storageKey, JSON.stringify(next));
		} catch {
			// The preferences still apply in the current browser session.
		}
	}
}
