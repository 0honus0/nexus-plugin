import { expect, it } from 'vitest';
import { isTerminalFindShortcut } from '../src/browser/terminal/terminal-search';

it('recognizes only unmodified Ctrl or Cmd plus F outside IME composition', () => {
	const event = (changes: Partial<KeyboardEvent>) =>
		({ key: 'f', ctrlKey: true, metaKey: false, ...changes }) as KeyboardEvent;

	expect(isTerminalFindShortcut(event({}))).toBe(true);
	expect(isTerminalFindShortcut(event({ key: 'F', ctrlKey: false, metaKey: true }))).toBe(true);
	for (const change of [
		{ key: 'g' },
		{ ctrlKey: false },
		{ metaKey: true },
		{ shiftKey: true },
		{ altKey: true },
		{ isComposing: true },
		{ defaultPrevented: true },
	]) {
		expect(isTerminalFindShortcut(event(change))).toBe(false);
	}
});
