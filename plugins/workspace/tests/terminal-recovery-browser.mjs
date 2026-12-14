import { TerminalControlSchema } from '../src/shared/workspace-types.ts';
import { Terminal } from '@xterm/xterm';
import { TerminalEchoLayer } from '../src/browser/terminal/terminal-echo-layer.ts';
import { serializeTerminal, TerminalCheckpoints } from '../src/browser/terminal/terminal-checkpoint.ts';

let terminal, echo;

export function start(cols, rows) {
	echo?.dispose();
	terminal?.dispose();
	document.body.replaceChildren();
	terminal = new Terminal({ cols, rows, scrollback: 2000, allowProposedApi: true });
	terminal.open(document.body);
	echo = new TerminalEchoLayer(
		terminal,
		() => 'off',
		() => {},
	);
}

function inspectBuffer(buffer) {
	const lines = [];
	const wide = [];
	for (let y = 0; y < buffer.length; y++) {
		const line = buffer.getLine(y);
		lines.push(line.translateToString(true));
		for (let x = 0; x < line.length; x++) {
			const cell = line.getCell(x);
			if (cell.getWidth() === 2) wide.push([x, y, cell.getChars()]);
		}
	}
	return { lines, wide, cursor: [buffer.cursorX, buffer.cursorY], history: buffer.baseY };
}

export function inspect() {
	const { active, normal } = terminal.buffer;
	return {
		cols: terminal.cols,
		rows: terminal.rows,
		type: active.type,
		modes: terminal.modes,
		normal: inspectBuffer(normal),
		alternate: active.type === 'alternate' ? inspectBuffer(active) : null,
	};
}

// Reference terminal never receives a checkpoint or a reset. Each resize follows
// completion of earlier bytes and precedes output generated at the new size.
export async function play(frames) {
	for (const { cols, rows, data } of frames) {
		terminal.resize(cols, rows);
		await new Promise((resolve) => terminal.write(new TextEncoder().encode(data), resolve));
	}
}

export async function checkpoint() {
	const data = await serializeTerminal(terminal);
	return { cols: terminal.cols, rows: terminal.rows, data };
}

export async function resume(snapshot) {
	const { cols, rows, data, tail } = TerminalControlSchema.parse(snapshot);
	await new Promise((resolve) => echo.snapshot(data, cols, rows, resolve, tail));
}

// Split after each byte, including inside UTF-8 characters. The echo path
// must preserve the same parser state as the continuous reference.
export async function receive(text) {
	for (const byte of new TextEncoder().encode(text)) echo.write(Uint8Array.of(byte));
	await new Promise((resolve) => terminal.write('', resolve));
}

export function promptStyle() {
	const cell = terminal.buffer.normal.getLine(0).getCell(0);
	return [cell.getFgColor(), Boolean(cell.isBold()), cell.getWidth(), cell.getChars()];
}

// Exercise the same scheduled serializer and settled signal used by TerminalPane.
// Keep the actual parser, timing and serialization under Chromium.
export async function scheduled(attachmentId) {
	const submitted = [];
	const first = Promise.withResolvers();
	const timer = setTimeout(() => first.reject(new Error('no checkpoint after writes settled')), 8000);
	const checkpoints = new TerminalCheckpoints(
		terminal,
		() => echo.settled,
		(value) => {
			submitted.push(value);
			first.resolve(value);
		},
	);
	try {
		checkpoints.restore({ attachmentId, generation: 3, offset: 7 });
		const output = new TextEncoder().encode('终端 A');
		echo.write(output);
		checkpoints.update(output.length);
		await first.promise;

		// Disconnect before the second deadline. Neither this timer nor any
		// output without an owner may submit after the disconnect.
		checkpoints.update(4);
		checkpoints.clear();
		checkpoints.update(4);
		await new Promise((resolve) => setTimeout(resolve, 1800));
		return submitted;
	} finally {
		clearTimeout(timer);
		checkpoints.clear();
	}
}

export async function interrupted() {
	let obsolete = 0;

	const encode = (text) => new TextEncoder().encode(text);

	echo.write(encode('old\x1b]0;interrupted'));
	echo.snapshot('discard', 80, 24, () => obsolete++);
	echo.write(encode('obsolete'));
	const ready = new Promise((resolve) =>
		echo.snapshot('fresh', 80, 24, resolve, [
			{ cols: 48, rows: 16, data: '\r\n尾部' },
			{ cols: 51, rows: 18, data: '\x1b[3;1H重放' },
		]),
	);
	echo.write(encode('即时输出'));
	await ready;
	await new Promise((resolve) => terminal.write('', resolve));
	return { obsolete, settled: echo.settled, state: inspect() };
}
