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
	readonly #screen: HTMLElement;
	readonly #layer = document.createElement('span');
	readonly #subscriptions: IDisposable[];
	#frame = 0;
	#writes = 0;
	#composing = false;
	#skipInput = false;
	#disposed = false;
	#epoch = 0;
	#restoration = 0;
	#predictionEnabled = false;
	#expiry: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private readonly terminal: Terminal,
		private readonly mode: () => LocalEchoMode,
		private readonly onPredictionChange: (enabled: boolean) => void,
	) {
		this.#echo = new TerminalLocalEcho(mode);
		this.#element = terminal.element!;
		this.#screen = this.#element.querySelector<HTMLElement>('.xterm-screen')!;
		this.#layer.className = 'workspace-terminal-echo';
		this.#layer.setAttribute('aria-hidden', 'true');
		this.#screen.append(this.#layer);
		this.#element.addEventListener('paste', this.ignoreInput, true);
		this.#element.addEventListener('compositionstart', this.#compositionStart, true);
		this.#element.addEventListener('compositionend', this.#compositionEnd, true);
		this.#subscriptions = [
			terminal.onRender(this.#schedule),
			terminal.onScroll(this.reset),
			terminal.onSelectionChange(this.reset),
		];
		this.#hide();
	}

	#eligible() {
		const buffer = this.terminal.buffer.active;
		return (
			!this.#composing &&
			buffer.type === 'normal' &&
			buffer.viewportY === buffer.baseY &&
			!this.terminal.modes.applicationCursorKeysMode &&
			!this.terminal.modes.applicationKeypadMode &&
			!this.terminal.modes.insertMode &&
			this.terminal.modes.mouseTrackingMode === 'none' &&
			!this.terminal.hasSelection() &&
			!buffer
				.getLine(buffer.baseY + buffer.cursorY)
				?.translateToString(true, buffer.cursorX)
				.trim()
		);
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
			!text ||
			this.#writes ||
			this.mode() === 'off' ||
			!eligible ||
			buffer.cursorX + width >= this.terminal.cols
		) {
			this.#hide();
			return;
		}
		const box = this.#screen.getBoundingClientRect(),
			cellWidth = box.width / this.terminal.cols,
			cellHeight = box.height / this.terminal.rows;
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

	snapshot(data: string, cols: number, rows: number, onReady: () => void) {
		const generation = ++this.#restoration;
		this.reset();
		this.terminal.resize(cols, rows);
		this.#writes++;
		// RIS resets in parser order. terminal.reset() would leave queued old output
		// to paint after the reset and duplicate parts of the restored snapshot.
		this.terminal.write('\x1bc' + data, () => {
			this.#writes--;
			if (this.#disposed || generation !== this.#restoration) return;
			onReady();
			this.#schedule();
		});
	}

	input(data: string, predict: boolean) {
		this.#echo.input(data, predict && !this.#skipInput && !this.#writes && this.#eligible());
		this.#skipInput = false;
		clearTimeout(this.#expiry);
		this.#expiry = setTimeout(this.#expire, 2000);
		this.#schedule();
	}

	write(data: Uint8Array) {
		// Decode in the caller's frame order, never asynchronously through Blob.text().
		const generation = this.#epoch;
		this.#writes++;
		this.#hide();
		const text = this.#decoder.decode(data, { stream: true });
		this.terminal.write(data, () => {
			this.#writes--;
			if (this.#disposed) return;
			if (generation === this.#epoch) this.#echo.output(text);
			this.#schedule();
		});
	}

	dispose() {
		this.#disposed = true;
		this.reset();
		cancelAnimationFrame(this.#frame);
		this.#subscriptions.forEach((item) => item.dispose());
		this.#element.removeEventListener('paste', this.ignoreInput, true);
		this.#element.removeEventListener('compositionstart', this.#compositionStart, true);
		this.#element.removeEventListener('compositionend', this.#compositionEnd, true);
		this.#layer.remove();
	}
}
