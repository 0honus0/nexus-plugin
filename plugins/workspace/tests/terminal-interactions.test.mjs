import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { createRenderer, ref, shallowRef } from 'vue';
import { inputScaleService } from '../../ui/tests/input-scale-service.mjs';
import { workspaceServicesKey } from '../src/browser/workspace-services.ts';
import { useTerminalInteractions } from '../src/browser/terminal/use-terminal-interactions.ts';

const renderer = createRenderer({
	createComment: () => ({}),

	insert() {},

	remove() {},
});

function fire(target, type, data = {}) {
	return target.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), data));
}

let root, terminal, active, connected, history, find, controls, link;

const touch = (y, identifier = 0) => ({ clientX: 30, clientY: y, identifier, target: root });

function swipe(start, end, ...moves) {
	fire(root, 'touchstart', { touches: [touch(start)] });
	for (const y of moves) fire(root, 'touchmove', { touches: [touch(y)] });
	fire(root, 'touchend', { touches: [], changedTouches: [touch(end)] });
}

beforeEach((t) => {
	globalThis.window = new EventTarget();
	globalThis.document = new EventTarget();
	globalThis.requestAnimationFrame = () => 1;
	globalThis.cancelAnimationFrame = () => {};
	root = new EventTarget();
	root.contains = (target) => target === root;
	root.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 200, bottom: 200 });
	root.querySelector = () => root;
	active = ref(true);
	connected = ref(true);
	history = t.mock.fn();
	find = t.mock.fn();
	link = t.mock.fn(() => false);
	const buffer = {
		viewportY: 20,
		type: 'normal',

		getLine: () => undefined,
	};
	let range;
	terminal = {
		rows: 20,
		cols: 30,
		element: root,
		buffer: { active: buffer },
		modes: { mouseTrackingMode: 'none' },
		textarea: {
			readOnly: false,

			getAttribute: () => null,

			setAttribute() {},

			removeAttribute() {},
		},

		blur() {},

		focus: t.mock.fn(),
		paste: t.mock.fn(),

		scrollLines(lines) {
			buffer.viewportY = Math.max(0, buffer.viewportY + lines);
		},

		clearSelection() {
			range = undefined;
		},

		hasSelection: () => !!range,

		getSelectionPosition: () => range,

		selectLines(y) {
			range = { start: { x: 0, y }, end: { x: 30, y } };
		},

		onSelectionChange: () => ({ dispose() {} }),

		onScroll: () => ({ dispose() {} }),

		attachCustomKeyEventHandler(handler) {
			this.handleKey = handler;
		},
	};
	const app = renderer.createApp({
		setup() {
			controls = useTerminalInteractions({
				root: shallowRef(root),
				frame: shallowRef(root),

				terminal: () => terminal,

				active: () => active.value,

				canInput: () => connected.value,

				canOpenHistory: () => buffer.viewportY === 0,

				resize: t.mock.fn(),
				onHistory: history,
				onFind: find,
				onLinkTap: link,
				report: assert.fail,
			});
			return () => null;
		},
	});
	app.provide(workspaceServicesKey, shallowRef({ ui: inputScaleService }));
	app.mount({});
	t.after(() => {
		app.unmount();
		delete navigator.clipboard;
		delete globalThis.window;
		delete globalThis.document;
		delete globalThis.requestAnimationFrame;
		delete globalThis.cancelAnimationFrame;
	});
});

test('short and coalesced swipes account for the entire path without focusing the keyboard', () => {
	swipe(160, 150);
	swipe(160, 80);
	swipe(160, 80, 155);
	swipe(160, 142, 154, 142);
	swipe(160, 160, 130);
	assert.equal(terminal.buffer.active.viewportY, 38);
	assert.equal(terminal.focus.mock.callCount(), 0);
	for (const type of ['mousedown', 'contextmenu', 'click']) assert.equal(fire(root, type, { detail: 1 }), false);
	fire(root, 'pointerdown', { pointerType: 'mouse' });
	assert.equal(fire(root, 'mousedown', { button: 0 }), true);
	swipe(160, 161);
	assert.equal(terminal.focus.mock.callCount(), 1);
});

test('history requires a fresh downward pull from the top and excludes cancellation and pinch', () => {
	terminal.buffer.active.viewportY = 2;
	swipe(30, 120);
	assert.equal(history.mock.callCount(), 0);
	swipe(30, 120);
	assert.equal(history.mock.callCount(), 1);
	fire(root, 'touchstart', { touches: [touch(30)] });
	fire(root, 'touchcancel', { touches: [], changedTouches: [touch(130)] });
	fire(root, 'touchstart', { touches: [touch(30)] });
	fire(root, 'touchstart', { touches: [touch(30), touch(90, 1)] });
	fire(root, 'touchend', { touches: [touch(30)], changedTouches: [touch(90, 1)] });
	fire(root, 'touchend', { touches: [], changedTouches: [touch(130)] });
	assert.equal(history.mock.callCount(), 1);
	assert.equal(terminal.focus.mock.callCount(), 0);
	assert.equal(terminal.textarea.readOnly, false);
});

test('search, history, tab changes and reconnect invalidate a pending clipboard read synchronously', async () => {
	for (const state of [active, connected]) {
		const clipboard = Promise.withResolvers();
		navigator.clipboard = { readText: () => clipboard.promise };
		const pending = controls.paste();
		state.value = false;
		if (state === active) {
			assert.equal(terminal.textarea.disabled, true);
			for (const type of ['keydown', 'input', 'compositionstart', 'paste', 'mousedown', 'wheel'])
				assert.equal(fire(root, type), false, type);
			terminal.textarea.value = '输入法';
			fire(root, 'compositionend');
			assert.equal(terminal.textarea.value, '');
			swipe(160, 160);
		}
		state.value = true;
		clipboard.resolve('old');
		await pending;
	}
	assert.equal(terminal.focus.mock.callCount(), 0);
	assert.equal(terminal.paste.mock.callCount(), 0);
	navigator.clipboard = { readText: async () => 'current' };
	await controls.paste();
	assert.deepEqual(terminal.paste.mock.calls[0].arguments, ['current']);
	assert.equal(terminal.focus.mock.callCount(), 1);
});

test('canceling a handle releases selection and keyboard state even when pointer capture is lost', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	for (const type of ['pointercancel', 'lostpointercapture', 'blur']) {
		fire(root, 'touchstart', { touches: [touch(30)] });
		t.mock.timers.tick(530);
		fire(root, 'touchend', { touches: [], changedTouches: [touch(30)] });
		assert.equal(controls.menu.value, true);
		assert.ok(controls.handles.value.start);
		const handle = Object.assign(new EventTarget(), {
			setPointerCapture() {},

			hasPointerCapture: () => false,
		});
		handle.addEventListener('pointerdown', (event) => controls.startHandle('start', event));
		fire(handle, 'pointerdown', { pointerId: 42, clientX: 10, clientY: 30 });
		assert.equal(controls.menu.value, false);
		assert.equal(terminal.textarea.readOnly, true);
		fire(window, type, { pointerId: 42 });
		assert.equal(terminal.hasSelection(), false);
		assert.deepEqual(controls.handles.value, {});
		assert.equal(terminal.textarea.readOnly, false);
	}
	swipe(160, 160);
	assert.equal(terminal.focus.mock.callCount(), 1);
});

test('a finger on another control does not leave the terminal waiting for its touchend', () => {
	const outside = { ...touch(90, 1), target: new EventTarget() };
	fire(root, 'touchstart', { touches: [outside, touch(30)] });
	fire(root, 'touchend', { touches: [outside], changedTouches: [touch(30)] });
	assert.equal(terminal.textarea.readOnly, false);
	swipe(160, 160);
	assert.equal(terminal.focus.mock.callCount(), 1);

	fire(root, 'touchstart', { touches: [touch(30)] });
	fire(root, 'touchend', { touches: [outside], changedTouches: [touch(30)] });
	assert.equal(terminal.textarea.readOnly, false);
	swipe(160, 160);
	assert.equal(terminal.focus.mock.callCount(), 2);
});

test('terminal shortcuts respect consumed key events and leave composition to xterm', async (t) => {
	const readText = t.mock.fn(async () => 'clipboard');
	navigator.clipboard = { readText };

	function keydown(key, options) {
		const event = new Event('keydown', { cancelable: true });
		return Object.assign(event, { key, ctrlKey: true, metaKey: false, ...options });
	}

	for (const key of ['f', 'v']) {
		const event = keydown(key, { shiftKey: key === 'v' });
		event.preventDefault();
		assert.equal(terminal.handleKey(event), false);
	}
	const composing = keydown('v', { shiftKey: true, isComposing: true });
	assert.equal(terminal.handleKey(composing), true);
	assert.equal(composing.defaultPrevented, false);
	assert.equal(readText.mock.callCount(), 0);
	assert.equal(find.mock.callCount(), 0);

	assert.equal(terminal.handleKey(keydown('c')), true);
	assert.equal(terminal.handleKey(keydown('f')), false);
	assert.equal(find.mock.callCount(), 1);
	assert.equal(terminal.handleKey(keydown('v', { shiftKey: true })), false);
	await Promise.resolve();
	assert.equal(readText.mock.callCount(), 1);
	assert.deepEqual(
		terminal.paste.mock.calls.map((call) => call.arguments),
		[['clipboard']],
	);
});

test('link taps precede focus and never activate during scroll, selection or remote mouse tracking', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	link.mock.mockImplementation(() => true);
	swipe(70, 72);
	assert.deepEqual(link.mock.calls[0].arguments, [{ x: 30, y: 72 }]);
	assert.equal(terminal.focus.mock.callCount(), 0);
	swipe(70, 140);
	fire(root, 'touchstart', { touches: [touch(30)] });
	t.mock.timers.tick(530);
	fire(root, 'touchend', { touches: [], changedTouches: [touch(30)] });
	terminal.modes.mouseTrackingMode = 'vt200';
	swipe(70, 70);
	assert.equal(link.mock.callCount(), 1);
});

test('non-composing virtual keys forward each committed edit once and defer IME composition to xterm', (t) => {
	terminal.textarea = Object.assign(root, terminal.textarea);
	terminal.input = t.mock.fn();
	const previous = globalThis.InputEvent;
	globalThis.InputEvent = Event;
	t.after(() => {
		if (previous) globalThis.InputEvent = previous;
		else delete globalThis.InputEvent;
	});

	const key = () => terminal.handleKey({ type: 'keydown', key: 'Unidentified', keyCode: 229 });

	for (const [inputType, data] of [
		['insertText', 'x'],
		['insertText', 'n'],
		['insertText', 'l'],
		['insertText', '🌍'],
		['deleteContentBackward', null],
		['insertLineBreak', null],
	]) {
		assert.equal(key(), false);
		assert.equal(fire(root, 'input', { inputType, data }), false);
		fire(root, 'keyup');
	}
	key();
	fire(root, 'compositionstart');
	assert.equal(fire(root, 'input', { inputType: 'insertCompositionText', data: '中', isComposing: true }), true);
	fire(root, 'compositionend');
	assert.equal(fire(root, 'input', { inputType: 'insertText', data: '中' }), true);
	assert.deepEqual(
		terminal.input.mock.calls.map((call) => call.arguments[0]),
		['x', 'n', 'l', '🌍', '\x7f', '\r'],
	);
});

test('horizontal handle motion stays on the selected row when grabbed below the row', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	terminal.select = t.mock.fn();
	fire(root, 'touchstart', { touches: [touch(33)] });
	t.mock.timers.tick(530);
	fire(root, 'touchend', { touches: [], changedTouches: [touch(33)] });
	const handle = Object.assign(new EventTarget(), {
		setPointerCapture() {},

		hasPointerCapture: () => false,
	});
	handle.addEventListener('pointerdown', (event) => controls.startHandle('end', event));
	fire(handle, 'pointerdown', { pointerId: 42, clientX: 290, clientY: 45 });
	fire(window, 'pointermove', { pointerId: 42, clientX: 260, clientY: 46 });
	assert.deepEqual(terminal.select.mock.calls[0].arguments, [0, 23, 27]);
});

test('the last handle position can arrive only on pointerup and is ignored on cancellation', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	terminal.select = t.mock.fn();
	const handle = Object.assign(new EventTarget(), {
		setPointerCapture() {},

		hasPointerCapture: () => false,
	});
	handle.addEventListener('pointerdown', (event) => controls.startHandle('end', event));
	for (const type of ['pointercancel', 'pointerup']) {
		fire(root, 'touchstart', { touches: [touch(33)] });
		t.mock.timers.tick(530);
		fire(root, 'touchend', { touches: [], changedTouches: [touch(33)] });
		fire(handle, 'pointerdown', { pointerId: 42, clientX: 290, clientY: 45 });
		fire(window, type, { pointerId: 42, clientX: 260, clientY: 46 });
	}
	assert.equal(terminal.select.mock.callCount(), 1);
	assert.deepEqual(terminal.select.mock.calls[0].arguments, [0, 23, 27]);
	assert.equal(controls.menu.value, true);
});

test('a newer selection supersedes a clipboard read or write before it resolves', async () => {
	terminal.selectAll = () => terminal.selectLines(20);
	terminal.getSelection = () => 'first';
	const read = Promise.withResolvers();
	const write = Promise.withResolvers();
	navigator.clipboard = {
		readText: () => read.promise,

		writeText: () => write.promise,
	};
	const copying = controls.copy();
	controls.selectAll();
	write.resolve();
	await copying;
	assert.equal(controls.menu.value, true);
	assert.equal(terminal.hasSelection(), true);

	const pasting = controls.paste();
	controls.selectAll();
	read.resolve('obsolete');
	await pasting;
	assert.equal(terminal.paste.mock.callCount(), 0);
	assert.equal(controls.menu.value, true);
});

test('a history pull is never also dispatched as scroll, and a reversal cannot open history', (t) => {
	terminal.buffer.active.viewportY = 0;
	const scroll = t.mock.method(terminal, 'scrollLines');
	swipe(70, 130, 85, 110);
	assert.equal(history.mock.callCount(), 1);
	assert.equal(scroll.mock.callCount(), 0);
	swipe(70, 140, 25);
	assert.equal(history.mock.callCount(), 1);
	assert.equal(terminal.buffer.active.viewportY, 0);
	fire(root, 'wheel', { deltaY: -50 });
	fire(root, 'wheel', { deltaY: -40 });
	assert.equal(history.mock.callCount(), 2);
});

test('disconnected text and composition cannot focus, paste, or invoke terminal input', async (t) => {
	connected.value = false;
	terminal.input = t.mock.fn();
	navigator.clipboard = { readText: t.mock.fn() };
	assert.equal(terminal.textarea.disabled, true);
	swipe(70, 70);
	fire(root, 'keydown', { key: 'Enter' });
	fire(root, 'compositionend', { data: '断开' });
	await controls.paste();
	assert.equal(terminal.focus.mock.callCount(), 0);
	assert.equal(terminal.input.mock.callCount(), 0);
	assert.equal(navigator.clipboard.readText.mock.callCount(), 0);
	connected.value = true;
	assert.equal(terminal.textarea.disabled, false);
});

test('Ctrl+wheel scales the active terminal without pulling history or carrying steps across tabs', () => {
	terminal.buffer.active.viewportY = 0;
	const current = controls.size.value;
	const data = { ctrlKey: true, deltaY: -40 };
	assert.equal(fire(root, 'wheel', data), false);
	active.value = false;
	active.value = true;
	assert.equal(fire(root, 'wheel', data), false);
	assert.equal(controls.size.value, current);
	assert.equal(fire(root, 'wheel', data), false);
	assert.equal(controls.size.value, current + 1);
	assert.equal(history.mock.callCount(), 0);
});

test('when xterm has no measurable screen a swipe cannot guess cell locations', () => {
	root.querySelector = () => null;
	swipe(160, 80);
	assert.equal(terminal.buffer.active.viewportY, 20);
	assert.equal(terminal.focus.mock.callCount(), 0);
});
