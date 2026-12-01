import { computed, reactive } from 'vue';
import type { TerminalModifierState } from './terminal-modifiers';

export type TerminalModifier = keyof TerminalModifierState;

export type StickyModifierLevel = 'off' | 'once' | 'locked';

export type StickyModifierLevels = Readonly<Record<TerminalModifier, StickyModifierLevel>>;

const STICKY_MODIFIER_DOUBLE_TAP_MS = 350;

const modifiers = ['ctrl', 'alt', 'shift'] as const;

export class StickyTerminalModifiers {
	readonly #levels = reactive<Record<TerminalModifier, StickyModifierLevel>>({
		ctrl: 'off',
		alt: 'off',
		shift: 'off',
	});
	readonly #armedAt: Record<TerminalModifier, number> = { ctrl: 0, alt: 0, shift: 0 };
	readonly levels: StickyModifierLevels = this.#levels;
	readonly active = computed<TerminalModifierState>(() => ({
		ctrl: this.#levels.ctrl !== 'off',
		alt: this.#levels.alt !== 'off',
		shift: this.#levels.shift !== 'off',
	}));

	/** Tap arms one input, a second tap in the double-tap window locks, and another turns it off. */
	toggle(modifier: TerminalModifier, now = Date.now()) {
		const level = this.#levels[modifier];
		if (level === 'off') {
			this.#levels[modifier] = 'once';
			this.#armedAt[modifier] = now;
		} else if (level === 'once' && now - this.#armedAt[modifier] <= STICKY_MODIFIER_DOUBLE_TAP_MS) {
			this.#levels[modifier] = 'locked';
		} else {
			this.#levels[modifier] = 'off';
		}
	}

	consume() {
		for (const modifier of modifiers) if (this.#levels[modifier] === 'once') this.#levels[modifier] = 'off';
	}

	clear() {
		for (const modifier of modifiers) this.#levels[modifier] = 'off';
	}
}
