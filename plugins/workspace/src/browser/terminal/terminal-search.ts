export function isTerminalFindShortcut(event: KeyboardEvent): boolean {
	return (
		!event.defaultPrevented &&
		!event.isComposing &&
		!event.altKey &&
		!event.shiftKey &&
		event.ctrlKey !== event.metaKey &&
		event.key.toLowerCase() === 'f'
	);
}
