import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, nextTick, shallowRef } from 'vue';
import { useInputScale } from '../plugins/ui/src/browser/use-input-scale.mjs';
import { usePinchZoom } from '../plugins/ui/src/browser/use-pinch-zoom.mjs';

test('wheel gestures are local to each active target and respect existing handlers', async (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const first = new EventTarget();
	const second = new EventTarget();
	const target = shallowRef(first);
	const value = shallowRef(10);
	const enabled = shallowRef(true);
	const scale = scope.run(() =>
		useInputScale({
			target,
			value,
			min: 8,
			max: 12,

			enabled: () => enabled.value,
		}),
	);
	await nextTick();

	function wheel(node, deltaY, ctrlKey = true, handled = false) {
		const event = Object.assign(new Event('wheel', { cancelable: true }), { ctrlKey, deltaY });
		if (handled) event.preventDefault();
		node.dispatchEvent(event);
		return event.defaultPrevented;
	}

	assert.equal(wheel(first, -72, false), false);
	wheel(first, -72, true, true);
	assert.equal(value.value, 10);
	assert.equal(wheel(first, -40), true);
	scale.beginPinch();
	target.value = second;
	assert.equal(wheel(first, -40), false);
	await nextTick();
	wheel(second, -40);
	scale.pinch(2);
	assert.equal(value.value, 10);
	wheel(second, -40);
	assert.equal(value.value, 11);
	enabled.value = false;
	assert.equal(wheel(second, -72), false);
	enabled.value = true;
	scale.beginPinch();
	scale.pinch(2);
	assert.equal(value.value, 12);
	scope.stop();
	assert.equal(wheel(second, 72), false);
});

test('pinch needs a fresh pair after cancellation, target replacement or another handler', async (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const target = shallowRef(new EventTarget());
	const zoom = t.mock.fn();
	const begin = t.mock.fn();
	scope.run(() => usePinchZoom(target, begin, zoom));
	await nextTick();

	function touch(type, xs, handled = false) {
		const touches = xs.map((clientX) => ({ clientX, clientY: 5, target: target.value }));
		const event = Object.assign(new Event(type, { cancelable: true }), { touches });
		if (handled) event.preventDefault();
		target.value.dispatchEvent(event);
		return event.defaultPrevented;
	}

	assert.equal(touch('touchstart', [0]), false);
	touch('touchstart', [0, 10], true);
	touch('touchstart', [0, 0]);
	assert.equal(begin.mock.callCount(), 0);
	touch('touchstart', [0, 10]);
	target.value = new EventTarget();
	await nextTick();
	assert.equal(touch('touchmove', [0, 20]), false);
	touch('touchstart', [0, 10]);
	touch('touchcancel', []);
	touch('touchmove', [0, 20]);
	touch('touchstart', [0, 10]);
	touch('touchmove', [0, 20, 30]);
	touch('touchmove', [0, 20]);
	touch('touchstart', [0, 10]);
	assert.equal(touch('touchmove', [0, 15], true), true);
	assert.equal(touch('touchmove', [0, 20]), false);
	touch('touchstart', [0, 10]);
	assert.equal(touch('touchmove', [0, 15]), true);
	assert.equal(zoom.mock.callCount(), 1);
	assert.deepEqual(zoom.mock.calls[0].arguments, [1.5]);
	scope.stop();
	assert.equal(touch('touchstart', [0, 10]), false);
});
