import { terminalScreen } from './terminal-screen';
import type { TerminalSegment } from '../../shared/workspace-types';
import type { IDisposable, Terminal } from '@xterm/xterm';
import type { LocalEchoMode } from '../../shared/workspace-catalog-types';
import { TerminalLocalEcho, terminalTextWidth } from './terminal-local-echo';

/** Visual prediction only: remote bytes always go to xterm unchanged, once, in order.
 * Keeping predictions outside its parser avoids rollback corruption with CJK/wrapping/ANSI.
 * This layer is intentionally neither selectable nor part of serialize/scrollback.
 */
export class TerminalEchoLayer {
	readonly #echo: TerminalLocalEcho;
	readonly #decoder = new TextDecoder();
	readonly #element: HTMLElement;
	readonly #screen: HTMLElement | undefined;
	readonly #layer = document.createElement('span');
	readonly #subscriptions: IDisposable[];
	#frame = 0;
	#writes = 0;
	#composing = false;
	#skipInput = false;
	#disposed = false;
	#epoch = 0;
	#restoration = 0;
	#duringRestore?: Uint8Array[];
	#predictionEnabled = false;
	#expiry: ReturnType<typeof setTimeout> | undefined;
	#echoLine: { row: number; column: number; prefix: string } | undefined;

	constructor(
		private readonly terminal: Terminal,
		private readonly mode: () => LocalEchoMode,
		private readonly onPredictionChange: (enabled: boolean) => void,
	) {
		this.#echo = new TerminalLocalEcho(mode);
		this.#element = terminal.element!;
		this.#screen = terminalScreen(terminal);
		this.#layer.className = 'workspace-terminal-echo';
		this.#layer.setAttribute('aria-hidden', 'true');
		this.#screen?.append(this.#layer);
		this.#element.addEventListener('paste', this.ignoreInput, true);
		this.#element.addEventListener('compositionstart', this.#compositionStart, true);
		this.#element.addEventListener('compositionend', this.#compositionEnd, true);
		this.#subscriptions = [
			terminal.onRender(this.#schedule),
			terminal.onScroll(() => {
				const { type, viewportY, baseY } = terminal.buffer.active;
				// Live output also scrolls xterm. Only leaving the normal live viewport invalidates learning.
				if (type !== 'normal' || viewportY !== baseY) this.reset();
			}),
			terminal.onSelectionChange(this.reset),
		];
		this.#hide();
	}

	#eligible() {
		const buffer = this.terminal.buffer.active;
		return (
			!!this.#screen &&
			!this.#composing &&
			buffer.type === 'normal' &&
			buffer.viewportY === buffer.baseY &&
			!this.terminal.modes.insertMode &&
			this.terminal.modes.mouseTrackingMode === 'none' &&
			!this.terminal.hasSelection() &&
			!buffer
				.getLine(buffer.baseY + buffer.cursorY)
				?.translateToString(true, buffer.cursorX)
				.trim()
		);
	}

	#readEchoLine() {
		if (!this.#echo.awaitingEcho || !this.#eligible()) return;
		const { baseY, cursorY, cursorX } = this.terminal.buffer.active;
		const row = baseY + cursorY;
		const line = this.terminal.buffer.active.getLine(row);
		if (line) return { row, column: cursorX, prefix: line.translateToString(false, 0, cursorX) };
	}

	#hide() {
		this.#layer.hidden = true;
		this.#layer.replaceChildren();
		this.terminal.element?.classList.remove('workspace-terminal-echo-active');
	}

	#publishPrediction(enabled: boolean) {
		if (enabled === this.#predictionEnabled) return;
		this.#predictionEnabled = enabled;
		this.onPredictionChange(enabled);
	}

	readonly #render = () => {
		this.#frame = 0;
		if (this.#disposed) return;
		const text = this.#echo.text(),
			buffer = this.terminal.buffer.active;
		const predicting = this.#echo.predictionEnabled;
		const eligible = (predicting || !!text) && this.#eligible();
		this.#publishPrediction(predicting && eligible);
		const width = terminalTextWidth(text);
		if (
			!this.#screen ||
			!text ||
			this.#writes ||
			this.mode() === 'off' ||
			!eligible ||
			buffer.cursorX + width >= this.terminal.cols
		) {
			this.#hide();
			return;
		}
		// This layer lives inside the screen and inherits the window's animation.
		const cellWidth = this.#screen.clientWidth / this.terminal.cols;
		const cellHeight = this.#screen.clientHeight / this.terminal.rows;
		if (!cellWidth || !cellHeight) {
			this.#hide();
			return;
		}
		Object.assign(this.#layer.style, {
			left: `${buffer.cursorX * cellWidth}px`,
			top: `${buffer.cursorY * cellHeight}px`,
			fontFamily: this.terminal.options.fontFamily,
			fontSize: `${this.terminal.options.fontSize}px`,
			fontWeight: String(this.terminal.options.fontWeight),
			lineHeight: `${cellHeight}px`,
			height: `${cellHeight}px`,
			color: this.terminal.options.theme?.foreground ?? '#ffffff',
		});
		this.#layer.replaceChildren();
		for (const char of text) {
			const span = document.createElement('span');
			span.textContent = char;
			span.style.width = `${terminalTextWidth(char) * cellWidth}px`;
			this.#layer.append(span);
		}
		const cursor = document.createElement('span');
		cursor.style.width = `${cellWidth}px`;
		cursor.style.background =
			this.terminal.options.theme?.cursor ?? this.terminal.options.theme?.foreground ?? '#ffffff';
		this.#layer.append(cursor);
		this.#layer.hidden = false;
		this.terminal.element!.classList.add('workspace-terminal-echo-active');
	};

	readonly #schedule = () => {
		if (!this.#disposed && !this.#frame) this.#frame = requestAnimationFrame(this.#render);
	};

	#clearPreview() {
		this.#epoch++;
		this.#echoLine = undefined;
		this.#decoder.decode();
		clearTimeout(this.#expiry);
		this.#hide();
		this.#publishPrediction(this.#echo.predictionEnabled && this.#eligible());
	}

	readonly reset = () => {
		this.#echo.reset();
		this.#clearPreview();
	};

	readonly #expire = () => {
		this.#echo.expire();
		this.#clearPreview();
	};

	readonly ignoreInput = () => {
		this.reset();
		this.#skipInput = true;
	};

	readonly #compositionStart = () => {
		this.#composing = true;
		this.reset();
	};

	readonly #compositionEnd = () => {
		this.#composing = false;
	};

	get settled() {
		return !this.#disposed && !this.#writes && !this.#duringRestore;
	}

	snapshot(data: string, cols: number, rows: number, onReady: () => void, tail: readonly TerminalSegment[] = []) {
		const generation = ++this.#restoration;
		this.reset();
		const waiting: Uint8Array[] = [];
		this.#duringRestore = waiting;
		let index = 0;

		const paint = (segment: TerminalSegment) => {
			if (this.terminal.cols !== segment.cols || this.terminal.rows !== segment.rows)
				this.terminal.resize(segment.cols, segment.rows);
			this.#writes++;
			this.terminal.write(segment.data, () => {
				this.#writes--;
				if (this.#disposed || generation !== this.#restoration) return;
				const next = tail[index++];
				if (next) return paint(next);
				this.#duringRestore = undefined;
				onReady();
				for (const bytes of waiting) this.write(bytes);
				this.#schedule();
			});
		};

		// Cancel any interrupted escape before RIS. Queue each resize after
		// the previous grid has painted, and live output after the final grid.
		paint({ data: '\x18\x1bc' + data, cols, rows });
	}

	input(data: string, predict: boolean) {
		this.#echo.input(data, predict && !this.#skipInput && !this.#writes && this.#eligible());
		this.#skipInput = false;
		clearTimeout(this.#expiry);
		this.#expiry = setTimeout(this.#expire, 2000);
		this.#schedule();
	}

	write(data: Uint8Array) {
		if (this.#duringRestore) {
			this.#duringRestore.push(data);
			return;
		}
		// Decode in the caller's frame order, never asynchronously through Blob.text().
		const generation = this.#epoch;
		if (!this.#writes) this.#echoLine = this.#readEchoLine();
		this.#writes++;
		this.#hide();
		const text = this.#decoder.decode(data, { stream: true });
		this.terminal.write(data, () => {
			this.#writes--;
			if (this.#disposed) return;
			if (generation === this.#epoch) {
				const before = this.#echoLine;
				const after = this.#readEchoLine();
				// A shell may repaint the command as it echoes. Confirm the append on the same rendered line.
				const appended =
					before &&
					after &&
					before.row === after.row &&
					after.column > before.column &&
					after.prefix.startsWith(before.prefix) &&
					/[\x08\x1b]/u.test(text) &&
					!/[\r\n]/u.test(text)
						? after.prefix.slice(before.prefix.length)
						: undefined;
				this.#echo.output(text, appended);
				this.#echoLine = this.#echo.awaitingEcho ? after : undefined;
			}
			this.#schedule();
		});
	}

	dispose() {
		this.#disposed = true;
		this.#duringRestore = undefined;
		this.reset();
		cancelAnimationFrame(this.#frame);
		this.#subscriptions.forEach((item) => item.dispose());
		this.#element.removeEventListener('paste', this.ignoreInput, true);
		this.#element.removeEventListener('compositionstart', this.#compositionStart, true);
		this.#element.removeEventListener('compositionend', this.#compositionEnd, true);
		this.#layer.remove();
	}
}
