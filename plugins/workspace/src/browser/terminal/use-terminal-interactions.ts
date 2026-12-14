import { terminalScreen } from './terminal-screen';
import { onMounted, onScopeDispose, ref, watch, type Ref } from 'vue';
import { useClipboard, useEventListener, useResizeObserver, useDocumentVisibility } from '@vueuse/core';
import { useInputScale } from '../../../../../shared/browser/composables/use-input-scale.mjs';
import { consume, useInputGestures, type InputPoint as Point } from '../input/input-gesture-api.js';
import type { IDisposable, Terminal } from '@xterm/xterm';
import { defaultTerminalFontSize } from '../../shared/workspace-terminal-types';
import { TerminalSelection } from './terminal-selection';
import { isTerminalFindShortcut } from './terminal-search';

export function useTerminalInteractions(options: {
	root: Ref<HTMLElement | undefined>;
	frame: Ref<HTMLElement | undefined>;
	terminal(): Terminal | undefined;
	active(): boolean;
	canInput(): boolean;
	fontSize?(): number;
	onFontSizeChange?(size: number): void;
	resize(): void;
	onPaste?(): void;
	onFind(): void;
	onLinkTap?(point: Point): boolean;
	canOpenHistory(): boolean;
	onHistory(): void;
	report(code: string): void;
}) {
	const size = ref(options.fontSize?.() ?? defaultTerminalFontSize),
		menu = ref(false),
		selected = ref(false);
	const selection = new TerminalSelection(options.terminal, () => options.frame.value);
	const { copy: writeClipboard } = useClipboard({ legacy: true });
	let keyboard: { readOnly: boolean; mode: string | null } | undefined;
	let generation = 0,
		pullHistory = false,
		lastWheel = -Infinity,
		remainder = 0,
		frame = 0;
	let drag:
		| { pointer: number; anchor: number; element: HTMLElement; offset: Point; point: Point; startY: number }
		| undefined;
	let extending: Point | undefined;

	const remoteMouse = () => options.terminal()?.modes.mouseTrackingMode !== 'none';

	function suppressKeyboard() {
		const t = options.terminal(),
			textarea = t?.textarea;
		if (!textarea) return;
		keyboard ??= { readOnly: textarea.readOnly, mode: textarea.getAttribute('inputmode') };
		textarea.readOnly = true;
		textarea.setAttribute('inputmode', 'none');
		t?.blur();
	}

	function restoreKeyboard(focus = false) {
		const t = options.terminal(),
			textarea = t?.textarea;
		if (textarea && keyboard) {
			if (!focus) t?.blur();
			textarea.readOnly = keyboard.readOnly;
			if (keyboard.mode === null) textarea.removeAttribute('inputmode');
			else textarea.setAttribute('inputmode', keyboard.mode);
		}
		keyboard = undefined;
		if (focus && options.active() && options.canInput()) t?.focus();
	}

	function resetSelection() {
		generation++;
		stopExtending();
		menu.value = false;
		selection.clear();
	}

	function close() {
		cancelGesture();
		resetSelection();
		restoreKeyboard();
	}

	function showMenu() {
		if (!options.frame.value) return;
		menu.value = true;
		selected.value = !!options.terminal()?.hasSelection();
	}

	async function copy() {
		const text = options.terminal()?.getSelection();
		if (!text) return;
		const revision = ++generation;
		try {
			// Preserve permission failures instead of treating a failed legacy copy as success.
			if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
			else await writeClipboard(text);
			if (revision === generation) close();
		} catch {
			if (revision === generation) options.report('WORKSPACE_CLIPBOARD_WRITE_FAILED');
		}
	}

	async function paste() {
		if (!options.active() || !options.canInput()) return;
		const revision = ++generation;
		try {
			const value = await navigator.clipboard.readText();
			if (revision !== generation || !options.active() || !options.canInput()) return;
			close();
			options.onPaste?.();
			options.terminal()?.paste(value);
			restoreKeyboard(true);
		} catch {
			if (revision === generation) options.report('WORKSPACE_CLIPBOARD_READ_FAILED');
		}
	}

	const scale = useInputScale({
		target: options.root,
		// 在 xterm 将滚轮解释成远端输入前处理本地字号。
		capture: true,
		value: size,
		min: 8,
		max: 40,
		enabled: options.active,

		onChange(size) {
			if (menu.value || drag) close();
			else selection.clear();
			options.onFontSizeChange?.(size);
			options.resize();
		},
	});

	function scroll(point: Point, pixels: number) {
		const t = options.terminal(),
			screen = terminalScreen(t);
		if (!t || !screen) return;
		const height = screen.getBoundingClientRect().height / t.rows;
		if (!height) return;
		remainder += pixels;
		const lines = Math.trunc(remainder / height);
		remainder -= lines * height;
		if (!lines) return;
		if (remoteMouse() || t.buffer.active.type === 'alternate') {
			for (let i = 0; i < Math.min(40, Math.abs(lines)); i++)
				t.element?.dispatchEvent(
					new WheelEvent('wheel', {
						bubbles: true,
						cancelable: true,
						clientX: point.x,
						clientY: point.y,
						deltaMode: 1,
						deltaY: Math.sign(lines),
					}),
				);
		} else t.scrollLines(lines);
	}

	function edgeScroll() {
		cancelAnimationFrame(frame);
		const point = drag?.point ?? extending,
			t = options.terminal();
		if (!point || !t || !options.active()) return;
		const box = terminalScreen(t)?.getBoundingClientRect();
		const buffer = t.buffer.active;
		if (!box || buffer.type !== 'normal') return;
		const lines = point.y < box.top + 12 ? -1 : point.y > box.bottom - 12 ? 1 : 0;
		if (!lines || (lines < 0 ? buffer.viewportY === 0 : buffer.viewportY === buffer.baseY)) return;
		t.scrollLines(lines);
		selection.extend(point, drag?.anchor);
		frame = requestAnimationFrame(edgeScroll);
	}

	function canPullHistory() {
		const terminal = options.terminal();
		return (
			options.canOpenHistory() &&
			!remoteMouse() &&
			terminal?.buffer.active.type === 'normal' &&
			!terminal.hasSelection()
		);
	}

	const cancelGesture = useInputGestures({
		target: options.root,
		enabled: options.active,

		onStart() {
			pullHistory = canPullHistory() && !drag && !menu.value;
			resetSelection();
			remainder = 0;
			if (document.activeElement !== options.terminal()?.textarea) suppressKeyboard();
		},

		onPan(point, deltaY, deltaX) {
			// Once the gesture starts scrolling it can never become a history pull,
			// even if momentum or a reversal takes the viewport back to the top.
			if (pullHistory && deltaY > Math.abs(deltaX) && canPullHistory()) return;
			pullHistory = false;
			scroll(point, -deltaY);
		},

		onHold(point) {
			suppressKeyboard();
			selection.word(point);
			extending = point;
			edgeScroll();
		},

		onHoldMove(point) {
			extending = point;
			selection.extend(point);
			edgeScroll();
		},

		onPinchStart() {
			resetSelection();
			if (document.activeElement !== options.terminal()?.textarea) suppressKeyboard();
			scale.beginPinch();
		},

		onPinch: scale.pinch,

		onCancel: close,

		onEnd(kind, delta, elapsed, end) {
			if (kind === 'hold') {
				stopExtending();
				selection.sync();
				showMenu();
				return;
			}
			const linked = kind === 'press' && !remoteMouse() && options.onLinkTap?.(end);
			restoreKeyboard(kind === 'press' && !linked);
			if (
				kind === 'pan' &&
				pullHistory &&
				elapsed < 400 &&
				delta.y > 32 &&
				delta.y > Math.abs(delta.x) &&
				canPullHistory()
			)
				options.onHistory();
		},
	});

	function stopExtending() {
		extending = undefined;
		cancelAnimationFrame(frame);
		const current = drag;
		if (!current) return;
		drag = undefined;
		if (current.element.hasPointerCapture(current.pointer)) current.element.releasePointerCapture(current.pointer);
	}

	function startHandle(handle: 'start' | 'end', event: PointerEvent) {
		if (drag || !options.active()) return;
		const start = selection.dragOrigin(handle);
		if (!start) return;
		event.preventDefault();
		event.stopPropagation();
		generation++;
		suppressKeyboard();
		menu.value = false;
		const element = event.currentTarget as HTMLElement;
		drag = {
			pointer: event.pointerId,
			anchor: start.anchor,
			element,
			point: start.point,
			startY: start.point.y,
			offset: { x: start.point.x - event.clientX, y: start.point.y - event.clientY },
		};
		element.setPointerCapture(event.pointerId);
	}

	function moveHandle(event: PointerEvent) {
		if (drag?.pointer !== event.pointerId) return;
		const x = event.clientX + drag.offset.x;
		const targetY = event.clientY + drag.offset.y;
		const y = Math.abs(targetY - drag.startY) < 4 ? drag.startY : targetY;
		if (drag.point.x === x && drag.point.y === y) return;
		const movedVertically = drag.point.y !== y;
		drag.point = { x, y };
		selection.extend(drag.point, drag.anchor);
		if (movedVertically) {
			if (y === drag.startY) cancelAnimationFrame(frame);
			else edgeScroll();
		}
	}

	useEventListener(
		window,
		'pointermove',
		(event) => {
			if (drag?.pointer !== event.pointerId) return;
			event.preventDefault();
			moveHandle(event);
		},
		{ passive: false },
	);
	useEventListener(window, ['pointerup', 'pointercancel', 'lostpointercapture'], (event) => {
		if (drag?.pointer !== event.pointerId) return;
		if (event.type !== 'pointerup') return close();
		moveHandle(event);
		stopExtending();
		showMenu();
	});
	useEventListener(document, 'pointerdown', (event) => {
		if (!options.active() || (event.target instanceof Node && options.frame.value?.contains(event.target))) return;
		close();
	});
	// xterm emits protocol replies and user input through the same onData channel.
	// Gate the DOM sources before they reach xterm so background replies still work.
	const capture = { capture: true, passive: false };
	useEventListener(
		options.root,
		[
			'keydown',
			'keypress',
			'keyup',
			'beforeinput',
			'input',
			'compositionstart',
			'compositionupdate',
			'compositionend',
			'paste',
			'mousemove',
			'wheel',
			'mousedown',
			'contextmenu',
		],
		(event) => {
			if (options.active()) return;
			// Let xterm end an existing composition with an empty value, including IME commits delayed until blur.
			const textarea = options.terminal()?.textarea;
			if (textarea && (event.type === 'compositionend' || event.type === 'input')) textarea.value = '';
			if (event.type !== 'compositionend') consume(event);
		},
		capture,
	);
	// Android's non-composing 229 key carries no text. Consume the committed
	// InputEvent once instead of letting deferred textarea diffs overlap.
	let virtualKey = false;
	useEventListener(
		options.root,
		['compositionstart', 'keyup', 'blur'],
		() => {
			virtualKey = false;
		},
		capture,
	);
	useEventListener(
		options.root,
		'input',
		(event) => {
			const t = options.terminal();
			if (!virtualKey || !t || event.target !== t.textarea || !(event instanceof InputEvent) || event.isComposing)
				return;
			virtualKey = false;
			const data =
				event.inputType === 'deleteContentBackward'
					? '\x7f'
					: event.inputType === 'insertLineBreak'
						? '\r'
						: event.inputType === 'insertText'
							? event.data
							: null;
			if (!data) return;
			consume(event);
			if (options.active() && options.canInput()) t.input(data, true);
		},
		capture,
	);
	useEventListener(
		options.root,
		'mousedown',
		(event) => {
			if (event.button === 2 && (!remoteMouse() || event.shiftKey)) consume(event);
		},
		capture,
	);
	useEventListener(
		options.root,
		'contextmenu',
		(event) => {
			event.preventDefault();
			if (remoteMouse() && !event.shiftKey) return;
			event.stopImmediatePropagation();
			if (options.terminal()?.hasSelection()) void copy();
			else void paste();
		},
		capture,
	);
	useEventListener(
		options.root,
		'wheel',
		(event) => {
			const fresh = event.timeStamp - lastWheel > 220;
			lastWheel = event.timeStamp;
			if (!fresh || event.ctrlKey || event.metaKey || event.deltaY >= 0 || !canPullHistory()) return;
			consume(event);
			options.onHistory();
		},
		capture,
	);

	function syncInput() {
		const t = options.terminal();
		if (!t?.textarea) return;
		const enabled = options.active() && options.canInput();
		if (!enabled) {
			virtualKey = false;
			close();
			t.blur();
			t.textarea.value = '';
		}
		t.textarea.disabled = !enabled;
	}

	watch([options.active, options.canInput], syncInput, { flush: 'sync' });
	watch(useDocumentVisibility(), (state) => {
		if (state !== 'visible') close();
	});
	useEventListener(window, 'blur', close);
	useResizeObserver(options.frame, () => selection.sync());
	const subscriptions: IDisposable[] = [];
	onMounted(() => {
		const t = options.terminal();
		if (!t) return;
		syncInput();
		subscriptions.push(
			t.onSelectionChange(() => {
				selected.value = t.hasSelection();
				selection.sync();
			}),
			t.onScroll(selection.sync),
		);
		t.attachCustomKeyEventHandler((event) => {
			if (event.defaultPrevented) return false;
			if (event.type !== 'keydown' || event.altKey || event.isComposing) return true;
			virtualKey = event.keyCode === 229 && event.key === 'Unidentified';
			if (virtualKey) return false;
			if (isTerminalFindShortcut(event)) {
				event.preventDefault();
				options.onFind();
				return false;
			}
			const key = event.key.toLowerCase(),
				shortcut = event.metaKey || (event.ctrlKey && event.shiftKey);
			if (key === 'c' && shortcut) {
				event.preventDefault();
				void copy();
				return false;
			}
			if (key === 'v' && event.ctrlKey && event.shiftKey) {
				event.preventDefault();
				void paste();
				return false;
			}
			return true;
		});
	});
	onScopeDispose(() => {
		close();
		for (const subscription of subscriptions) subscription.dispose();
	});
	return {
		size,
		menu,
		selected,
		handles: selection.handles,
		copy,
		paste,
		close,
		startHandle,

		selectAll() {
			generation++;
			selection.all();
			showMenu();
		},

		canPaste: options.canInput,
	};
}
