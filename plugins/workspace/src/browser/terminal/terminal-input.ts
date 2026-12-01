import type { SessionTransport } from '../use-session-transport';
import { StickyTerminalModifiers } from './terminal-sticky-modifiers';
import { applyTerminalModifiers } from './terminal-modifiers';
import { encodeTerminalKey, type TerminalKey } from './terminal-keys';

/** One input path for physical/system keyboards and the auxiliary keyboard, owned by this session. */
export class TerminalInput {
	readonly modifiers = new StickyTerminalModifiers();
	readonly #listeners = new Set<(data: string, predict: boolean) => void>();

	#cursorMode = () => false;

	constructor(private readonly transport: SessionTransport) {}

	send(data: string, predict = true) {
		if (!this.transport.connected.value || this.transport.terminalClosed.value) return false;
		const modified = applyTerminalModifiers(data, this.modifiers.active.value);
		const value = modified ?? data;
		if (!this.transport.send({ type: 'input', data: value })) return false;
		if (modified !== null) this.modifiers.consume();
		for (const listener of this.#listeners) listener(value, predict);
		return true;
	}

	command(data: string) {
		return this.send(data.replace(/\r?\n/g, '\r') + '\r', false);
	}

	key(key: TerminalKey) {
		return this.send(encodeTerminalKey(key, { applicationCursorKeys: this.#cursorMode() }));
	}

	onSent(listener: (data: string, predict: boolean) => void) {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	bindCursorMode(reader: () => boolean) {
		this.#cursorMode = reader;
		return () => {
			if (this.#cursorMode === reader) this.#cursorMode = () => false;
		};
	}

	dispose() {
		this.modifiers.clear();
		this.#listeners.clear();
		this.#cursorMode = () => false;
	}
}
