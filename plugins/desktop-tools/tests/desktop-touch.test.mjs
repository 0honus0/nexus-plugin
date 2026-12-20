import assert from 'node:assert/strict';
import test from 'node:test';
import { DesktopTouch } from '../src/browser/adapters/desktop-touch.ts';
import { attachMobileInput } from '../src/browser/adapters/desktop-mobile-input.ts';

function mockEventEnvironment(t) {
	class BrowserEvent extends Event {
		constructor(type, { bubbles, cancelable, ...values }) {
			super(type, { bubbles, cancelable });
			Object.assign(this, values);
		}
	}
	for (const [name, value] of Object.entries({
		window: new EventTarget(),
		MouseEvent: BrowserEvent,
		WheelEvent: BrowserEvent,
		InputEvent: BrowserEvent,
	})) {
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
		Object.defineProperty(globalThis, name, { value, configurable: true });
		t.after(() => {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		});
	}
}

function mountTouch(t) {
	let touch;
	t.after(() => touch?.close());
	mockEventEnvironment(t);
	const events = [];
	const bounds = { left: 20, top: 10, width: 320, height: 240 };
	const element = Object.assign(new EventTarget(), {
		style: { touchAction: 'auto' },
		parentElement: { getBoundingClientRect: () => bounds },
	});
	const surface = Object.assign(new EventTarget(), { getBoundingClientRect: () => bounds });
	touch = new DesktopTouch(element, surface, 'direct');
	for (const type of ['mousedown', 'mouseup', 'wheel', 'mousemove'])
		surface.addEventListener(type, (event) => events.push(event));

	function dispatch(type, ...points) {
		const event = new Event('touch' + type, { cancelable: true });
		const touches = points.map(([clientX, clientY]) => ({ clientX, clientY }));
		element.dispatchEvent(Object.assign(event, { touches }));
		return event.defaultPrevented;
	}

	return { element, surface, events, touch, dispatch };
}

test('pinch locks to local zoom, maps taps in transformed bounds, and fits without wheel or right click', (t) => {
	const { element, surface, events, touch, dispatch } = mountTouch(t);
	dispatch('start', [130, 130], [230, 130]);
	dispatch('move', [127, 130], [233, 130]);
	assert.equal(element.style.transform, undefined);
	dispatch('move', [80, 130], [280, 130]);
	assert.equal(element.style.transform, 'translate(0%, 0%) scale(2)');
	dispatch('move', [80, 175], [280, 175]);
	dispatch('end', [80, 175]);
	dispatch('end');
	assert.deepEqual(events, []);
	const rect = { left: -140, top: -65, width: 640, height: 480 };
	surface.getBoundingClientRect = () => rect;
	dispatch('start', [180, 175]);
	dispatch('end');
	const down = events.find((e) => e.type === 'mousedown');
	assert.equal(down.button, 0);
	assert.equal((down.clientX - rect.left) / rect.width, 0.5);
	assert.equal((down.clientY - rect.top) / rect.height, 0.5);
	touch.fit();
	assert.equal(element.style.transform, '');
});

test('two-finger motion locks to remote scroll, a stationary pair still sends exactly one right click', (t) => {
	const { element, events, dispatch } = mountTouch(t);
	dispatch('start', [80, 80], [180, 80]);
	dispatch('move', [80, 96], [180, 96]);
	dispatch('move', [50, 100], [210, 100]);
	dispatch('end');
	assert.equal(element.style.transform, undefined);
	assert.deepEqual(
		events.map((e) => [e.type, e.deltaY]),
		[
			['wheel', -16],
			['wheel', -4],
		],
	);
	events.length = 0;
	dispatch('start', [80, 80], [180, 80]);
	dispatch('end', [80, 80]);
	dispatch('end');
	assert.deepEqual(
		events.map((e) => [e.type, e.button]),
		[
			['mousedown', 2],
			['mouseup', 2],
		],
	);
});

test('partial lifts, replaced fingers, three touches and cancellation never become unintended clicks', (t) => {
	const { events, dispatch } = mountTouch(t);
	for (const next of ['move', 'start', 'cancel']) {
		dispatch('start', [80, 80], [180, 80]);
		dispatch('end', [80, 80]);
		if (next === 'start') dispatch(next, [80, 80], [110, 90]);
		else dispatch(next, [100, 80]);
		dispatch('end');
	}
	dispatch('start', [50, 40], [60, 40], [70, 40]);
	dispatch('move', [50, 50], [60, 60]);
	dispatch('end');
	assert.deepEqual(events, []);
});

test('interrupted drags release once and disposal detaches listeners and cancels long press', (t) => {
	const { element, events, touch, dispatch } = mountTouch(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	for (const cause of ['cancel', 'blur', 'mode', 'third', 'fit']) {
		touch.setMode('direct');
		dispatch('start', [80, 80]);
		dispatch('end');
		events.length = 0;
		dispatch('start', [80, 80]);
		dispatch('move', [110, 80]);
		if (cause === 'cancel') dispatch('cancel', [110, 80]);
		if (cause === 'blur') window.dispatchEvent(new Event('blur'));
		if (cause === 'mode') touch.setMode('touchpad');
		if (cause === 'fit') touch.fit();
		if (cause === 'third') dispatch('start', [110, 80], [130, 120], [140, 180]);
		dispatch('end');
		assert.deepEqual(
			events.filter((e) => e.type !== 'mousemove').map((e) => [e.type, e.buttons]),
			[
				['mousedown', 1],
				['mouseup', 0],
			],
			cause,
		);
	}
	touch.setMode('direct');
	dispatch('start', [60, 50]);
	touch.close();
	events.length = 0;
	assert.equal(element.style.touchAction, 'auto');
	assert.equal(dispatch('start', [70, 50]), false);
	t.mock.timers.tick(500);
	assert.deepEqual(events, []);
});

test('IME sends one committed string and preserves distinct insertions, backspace and line breaks', (t) => {
	mockEventEnvironment(t);
	const field = new EventTarget();
	const texts = [];
	const keys = [];
	const detach = attachMobileInput(
		field,
		(text) => texts.push(text),
		(key, down) => {
			keys.push([key.code, down]);
			return true;
		},
		() => true,
	);
	t.after(detach);
	field.dispatchEvent(new Event('compositionstart'));
	field.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data: '中', isComposing: true }));
	field.dispatchEvent(Object.assign(new Event('compositionend'), { data: '中文' }));
	field.dispatchEvent(new InputEvent('input', { inputType: 'insertFromComposition', data: '中文' }));
	field.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: '中文', cancelable: true }));
	for (const inputType of ['deleteContentBackward', 'insertLineBreak'])
		field.dispatchEvent(new InputEvent('beforeinput', { inputType, cancelable: true }));
	assert.deepEqual(texts, ['中文', '中文']);
	assert.deepEqual(keys, [
		['Backspace', true],
		['Backspace', false],
		['Enter', true],
		['Enter', false],
	]);
});
