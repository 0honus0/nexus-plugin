import { ref } from 'vue';
import type { Terminal } from '@xterm/xterm';
import type { InputPoint as Point } from '../input/input-gesture-api';

/** Uses public xterm buffer cells, including wide characters; never reaches into renderer internals. */
export class TerminalSelection {
	readonly handles = ref<{ start?: Point; end?: Point }>({});
	#base: { start: number; end: number } | undefined;

	constructor(
		private readonly getTerminal: () => Terminal | undefined,
		private readonly getFrame: () => HTMLElement | undefined,
	) {}

	#cell(point: Point) {
		const t = this.getTerminal(),
			screen = t?.element?.querySelector('.xterm-screen');
		if (!t || !screen) return;
		const rect = screen.getBoundingClientRect();
		if (!rect.width || !rect.height) return;
		const row =
			t.buffer.active.viewportY +
			Math.max(0, Math.min(t.rows - 1, Math.floor(((point.y - rect.top) * t.rows) / rect.height)));
		let col = Math.max(0, Math.min(t.cols - 1, Math.floor(((point.x - rect.left) * t.cols) / rect.width)));
		const line = t.buffer.active.getLine(row);
		while (col > 0 && line?.getCell(col)?.getWidth() === 0) col--;
		return { row, col, width: line?.getCell(col)?.getWidth() || 1 };
	}

	#capture() {
		const t = this.getTerminal(),
			range = t?.getSelectionPosition();
		this.#base =
			t && range
				? { start: range.start.y * t.cols + range.start.x, end: range.end.y * t.cols + range.end.x }
				: undefined;
	}

	readonly sync = () => {
		const t = this.getTerminal(),
			range = t?.getSelectionPosition(),
			frame = this.getFrame();
		const screen = t?.element?.querySelector('.xterm-screen');
		if (!t || !range || !frame || !screen || !this.#base) {
			this.handles.value = {};
			return;
		}
		const outer = frame.getBoundingClientRect(),
			rect = screen.getBoundingClientRect();
		if (!outer.width || !outer.height || !rect.width || !rect.height) {
			this.handles.value = {};
			return;
		}
		// The handles are positioned inside the frame, in its unscaled CSS pixels.
		const scaleX = frame.offsetWidth / outer.width;
		const scaleY = frame.offsetHeight / outer.height;
		const left = (rect.left - outer.left) * scaleX - frame.clientLeft + frame.scrollLeft;
		const top = (rect.top - outer.top) * scaleY - frame.clientTop + frame.scrollTop;
		const cellWidth = (rect.width * scaleX) / t.cols;
		const cellHeight = (rect.height * scaleY) / t.rows;

		const position = (x: number, y: number) => {
			const row = y - t.buffer.active.viewportY;
			return row < 0 || row >= t.rows
				? undefined
				: {
						x: Math.max(12, Math.min(frame.clientWidth - 12, left + x * cellWidth)),
						y: Math.max(12, Math.min(frame.clientHeight - 16, top + (row + 1) * cellHeight)),
					};
		};

		this.handles.value = {
			start: position(range.start.x, range.start.y),
			end: position(range.end.x, range.end.y),
		};
	};

	word(point: Point) {
		const t = this.getTerminal(),
			c = this.#cell(point);
		if (!t || !c) return;
		const line = t.buffer.active.getLine(c.row);

		const text = (col: number) => {
			const value = line?.getCell(col);
			return value?.getWidth() === 0 || /\S/u.test(value?.getChars() ?? '');
		};

		if (!text(c.col)) t.selectLines(c.row, c.row);
		else {
			let start = c.col,
				end = c.col + c.width;
			while (start > 0 && text(start - 1)) start--;
			while (end < t.cols && text(end)) end++;
			t.select(start, c.row, end - start);
		}
		this.#capture();
		this.sync();
	}

	extend(point: Point, anchor?: number) {
		const t = this.getTerminal(),
			c = this.#cell(point),
			base = this.#base;
		if (!t || !c || !base) return;
		const target = c.row * t.cols + c.col;
		const start = Math.min(anchor ?? base.start, target);
		const end = Math.max(anchor ?? base.end, target + c.width);
		t.select(start % t.cols, Math.floor(start / t.cols), Math.max(1, end - start));
		this.sync();
	}

	dragOrigin(handle: 'start' | 'end') {
		this.#capture();
		const t = this.getTerminal();
		const rect = t?.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
		if (!this.#base || !t || !rect) return;
		// Anchor the drag to the selected cell, not to the user's contact below it.
		const index = handle === 'start' ? this.#base.start : this.#base.end - 1;
		return {
			anchor: handle === 'start' ? this.#base.end : this.#base.start,
			point: {
				x: rect.left + (((index % t.cols) + 0.5) * rect.width) / t.cols,
				y: rect.top + ((Math.floor(index / t.cols) - t.buffer.active.viewportY + 0.5) * rect.height) / t.rows,
			},
		};
	}

	all() {
		this.getTerminal()?.selectAll();
		this.#capture();
		this.sync();
	}

	clear() {
		this.#base = undefined;
		this.handles.value = {};
		this.getTerminal()?.clearSelection();
	}
}
