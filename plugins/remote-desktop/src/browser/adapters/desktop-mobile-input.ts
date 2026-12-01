import type { RemoteDesktopKey } from '../desktop-peer';

export function attachMobileInput(
	field: HTMLTextAreaElement | null,
	sendText: (text: string) => void,
	sendKey: (key: RemoteDesktopKey, down: boolean) => boolean,
	enabled: () => boolean,
	captureKeys = true,
): () => void {
	if (!field) return () => {};
	const inputField = field;
	const keys = new Map<string, RemoteDesktopKey>();
	let composing = false;
	let committed: string | undefined;
	let sameTask = false;
	let commitTimer: ReturnType<typeof setTimeout> | undefined;

	function clearCommit(): void {
		clearTimeout(commitTimer);
		committed = undefined;
		sameTask = false;
	}

	function forwardInput(event: InputEvent, value: string): boolean {
		const duplicate = committed === value && (sameTask || event.inputType === 'insertFromComposition');
		clearCommit();
		if (duplicate) return true;
		if (event.inputType.startsWith('insert') && value) {
			sendText(value);
			return true;
		}
		const key = {
			deleteContentBackward: 'Backspace',
			deleteContentForward: 'Delete',
			insertLineBreak: 'Enter',
			insertParagraph: 'Enter',
		}[event.inputType];
		if (!key) return false;
		sendKey({ key, code: key }, true);
		sendKey({ key, code: key }, false);
		return true;
	}

	function beforeInput(event: InputEvent): void {
		if (composing || event.isComposing || !event.cancelable || !enabled()) return;
		if (forwardInput(event, event.data ?? '')) event.preventDefault();
	}

	function input(event: Event): void {
		if (!(event instanceof InputEvent) || composing || event.isComposing || !enabled()) return;
		forwardInput(event, event.data ?? inputField.value);
		inputField.value = '';
	}

	function compositionStart(): void {
		clearCommit();
		composing = true;
	}

	function compositionEnd(event: CompositionEvent): void {
		composing = false;
		if (enabled() && event.data) {
			committed = event.data;
			sameTask = true;
			commitTimer = setTimeout(() => {
				sameTask = false;
			}, 0);
			sendText(event.data);
		}
		inputField.value = '';
	}

	function keydown(event: KeyboardEvent): void {
		if (composing || event.isComposing || event.key === 'Process' || event.key === 'Dead' || !enabled()) return;
		clearCommit();
		const shortcut = (event.ctrlKey || event.altKey || event.metaKey) && !event.getModifierState('AltGraph');
		if (!shortcut && [...event.key].length === 1) return;
		const code = event.code || event.key;
		const key = keys.get(code) ?? { key: event.key, code };
		if (!sendKey(key, true)) return;
		keys.set(code, key);
		event.preventDefault();
		event.stopPropagation();
	}

	function keyup(event: KeyboardEvent): void {
		const code = event.code || event.key;
		const key = keys.get(code);
		if (!key) return;
		keys.delete(code);
		sendKey(key, false);
		event.preventDefault();
		event.stopPropagation();
	}

	function release(): void {
		for (const key of keys.values()) sendKey(key, false);
		keys.clear();
		clearCommit();
		composing = false;
		inputField.value = '';
	}

	field.addEventListener('beforeinput', beforeInput);
	field.addEventListener('input', input);
	field.addEventListener('compositionstart', compositionStart);
	field.addEventListener('compositionend', compositionEnd);
	field.addEventListener('blur', release);
	window.addEventListener('blur', release);
	if (captureKeys) {
		field.addEventListener('keydown', keydown);
		field.addEventListener('keyup', keyup);
	}
	return () => {
		release();
		field.removeEventListener('beforeinput', beforeInput);
		field.removeEventListener('input', input);
		field.removeEventListener('compositionstart', compositionStart);
		field.removeEventListener('compositionend', compositionEnd);
		field.removeEventListener('blur', release);
		window.removeEventListener('blur', release);
		if (captureKeys) {
			field.removeEventListener('keydown', keydown);
			field.removeEventListener('keyup', keyup);
		}
	};
}
