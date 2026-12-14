import type { Terminal } from '@xterm/xterm';
import type { TerminalSnapshot } from '../../shared/workspace-types';

const screenLimit = 256 << 10;
const encoder = new TextEncoder();

// Load the official serializer after first paint. It reads xterm's actual cells,
// never the separate local prediction layer, search decorations or clipboard.
export async function serializeTerminal(terminal: Terminal): Promise<string | undefined> {
	const { SerializeAddon } = await import('@xterm/addon-serialize');
	const serializer = new SerializeAddon();
	serializer.activate(terminal);
	try {
		for (const scrollback of [2000, 400, 0]) {
			let data = serializer.serialize({ scrollback });
			// A full-width last row (notably tmux's status bar) can shift
			// SerializeAddon's relative cursor correction one column left.
			const { cursorX, cursorY } = terminal.buffer.active;
			if (cursorX < terminal.cols) data += '\x1b[' + (cursorY + 1) + ';' + (cursorX + 1) + 'H';
			if (data.length <= screenLimit && encoder.encode(data).length <= screenLimit) return data;
		}
	} finally {
		serializer.dispose();
	}
}

export interface ScreenCheckpoint {
	type: 'checkpoint';
	attachmentId: string;
	generation: number;
	offset: number;
	cols: number;
	rows: number;
	data: string;
}

export class TerminalCheckpoints {
	#timer?: ReturnType<typeof setTimeout>;
	#owner?: Pick<TerminalSnapshot, 'attachmentId' | 'generation'>;
	#offset = 0;
	#last = 0;
	#lastAttempt = 0;
	#urgent = false;

	constructor(
		private readonly terminal: Terminal,
		private readonly settled: () => boolean,
		private readonly submit: (screen: ScreenCheckpoint) => void,
	) {}

	restore({ attachmentId, generation, offset }: TerminalSnapshot) {
		this.clear();
		this.#owner = { attachmentId, generation };
		this.#offset = this.#last = offset;
	}

	update(bytes = 0) {
		this.#offset += bytes;
		if (!this.#owner || !this.#offset) return;
		// Coalesce interactive output. Under sustained output take an earlier
		// checkpoint while the preceding bytes still fit the server's window.
		const urgent = this.#offset - this.#last >= 64 << 10;
		if (this.#timer && (!urgent || this.#urgent)) return;
		this.#urgent = urgent;
		clearTimeout(this.#timer);
		const delay = urgent ? Math.max(0, 500 - (performance.now() - this.#lastAttempt)) : 1500;
		this.#timer = setTimeout(() => void this.#capture(), delay);
	}

	async #capture(retry = true) {
		this.#timer = undefined;
		this.#lastAttempt = performance.now();
		const owner = this.#owner;
		if (!owner) return;
		if (!this.settled()) {
			if (retry) this.#timer = setTimeout(() => void this.#capture(false), 500);
			return;
		}
		const offset = this.#offset;
		const { cols, rows } = this.terminal;
		try {
			const data = await serializeTerminal(this.terminal);
			if (
				this.#owner !== owner ||
				offset !== this.#offset ||
				!this.settled() ||
				this.terminal.cols !== cols ||
				this.terminal.rows !== rows ||
				data === undefined
			)
				return;
			this.#last = offset;
			this.submit({ type: 'checkpoint', ...owner, offset, cols, rows, data });
		} catch {
			// A failed optional chunk or a released renderer leaves raw replay available.
		}
	}

	clear() {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#owner = undefined;
	}
}
