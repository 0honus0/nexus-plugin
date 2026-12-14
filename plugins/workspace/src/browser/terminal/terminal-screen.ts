import type { Terminal } from '@xterm/xterm';

// xterm 6 exposes the terminal root but no grid rectangle. Its distributed stylesheet
// identifies the cell grid. Without that surface, skip coordinate-based interactions
// and prediction instead of treating the scrollbar and margins as terminal cells.
export function terminalScreen(terminal?: Terminal) {
	return terminal?.element?.querySelector<HTMLElement>('.xterm-screen') ?? undefined;
}
