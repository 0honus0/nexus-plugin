import { useEventListener } from '@vueuse/core';
import type { Ref } from 'vue';

export type InputPoint = { x: number; y: number };

type Gesture = 'press' | 'pan' | 'hold' | 'pinch' | 'blocked';

function point(touch: Touch): InputPoint {
	return { x: touch.clientX, y: touch.clientY };
}

function span(touches: TouchList) {
	return Math.hypot(touches[1]!.clientX - touches[0]!.clientX, touches[1]!.clientY - touches[0]!.clientY);
}

export function consume(event: Event) {
	if (event.cancelable) event.preventDefault();
	event.stopImmediatePropagation();
}

/** One touch owner: a pinch never falls back to a tap/pan until every finger is lifted. */
export function useInputGestures(options: {
	target: Ref<HTMLElement | undefined>;
	enabled(): boolean;
	onStart(): void;
	onPan(point: InputPoint, deltaY: number, deltaX: number): void;
	onHold(point: InputPoint): void;
	onHoldMove(point: InputPoint): void;
	onPinchStart(): void;
	onPinch(ratio: number): void;
	onEnd(kind: Gesture, delta: InputPoint, elapsed: number, end: InputPoint): void;
	onCancel(): void;
}) {
	let kind: Gesture | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let origin: Touch,
		previous: Touch,
		started = 0,
		distance = 0;
	let touchUntil = 0;
	const capture = { capture: true, passive: false };

	function cancel() {
		clearTimeout(timer);
		if (kind) touchUntil = Date.now() + 800;
		kind = undefined;
	}

	// touches includes contacts on other controls, whose touchend never reaches this target.
	function outside(touch: Touch) {
		return !options.target.value?.contains(touch.target as Node);
	}

	function start(event: TouchEvent) {
		consume(event);
		if (!options.enabled()) return;
		if (event.touches.length > 1 && Array.from(event.touches).some(outside)) return options.onCancel();
		clearTimeout(timer);
		if (event.touches.length === 1 && !kind) {
			origin = previous = event.touches[0]!;
			started = event.timeStamp;
			kind = 'press';
			options.onStart();
			timer = setTimeout(() => {
				if (kind !== 'press') return;
				kind = 'hold';
				options.onHold(point(previous));
			}, 520);
		} else if (event.touches.length === 2 && kind !== 'blocked') {
			kind = 'pinch';
			distance = span(event.touches);
			options.onPinchStart();
		} else kind = 'blocked';
	}

	function move(next: Touch) {
		if (kind === 'press' && Math.hypot(next.clientX - origin.clientX, next.clientY - origin.clientY) >= 8) {
			clearTimeout(timer);
			kind = 'pan';
			previous = origin;
		}
		if (next.clientX === previous.clientX && next.clientY === previous.clientY) return;
		if (kind === 'pan')
			options.onPan(point(next), next.clientY - previous.clientY, next.clientX - previous.clientX);
		if (kind === 'hold') options.onHoldMove(point(next));
		previous = next;
	}

	function finish(event: TouchEvent) {
		if (!kind) return;
		consume(event);
		clearTimeout(timer);
		if (event.type === 'touchcancel') return options.onCancel();
		if (event.touches.length) {
			if (Array.from(event.touches).some(outside)) return options.onCancel();
			kind = 'blocked';
			return;
		}
		if (kind === 'blocked' || kind === 'pinch') return options.onCancel();
		// A quick swipe may produce no touchmove or cross the threshold only at lift.
		const last = Array.from(event.changedTouches).find((touch) => touch.identifier === origin.identifier);
		if (!last) return options.onCancel();
		move(last);
		const completed = kind;
		cancel();
		options.onEnd(
			completed,
			{ x: last.clientX - origin.clientX, y: last.clientY - origin.clientY },
			event.timeStamp - started,
			point(last),
		);
	}

	useEventListener(options.target, 'touchstart', start, capture);
	useEventListener(
		options.target,
		'touchmove',
		(event) => {
			if (!kind) return;
			consume(event);
			if (kind === 'pinch' && event.touches.length === 2 && distance > 0) {
				options.onPinch(span(event.touches) / distance);
			} else if (
				kind !== 'pinch' &&
				kind !== 'blocked' &&
				event.touches.length === 1 &&
				event.touches[0]!.identifier === origin.identifier
			) {
				move(event.touches[0]!);
			}
		},
		capture,
	);
	useEventListener(options.target, ['touchend', 'touchcancel'], finish, capture);
	// Suppress compatibility events before xterm's mousedown/contextmenu handlers focus its textarea.
	useEventListener(
		options.target,
		'pointerdown',
		(event) => {
			if (event.pointerType === 'mouse') touchUntil = 0;
		},
		capture,
	);
	useEventListener(
		options.target,
		['mousedown', 'contextmenu', 'click'],
		(event) => {
			if (event.type === 'click' && !event.detail) return;
			if (kind || Date.now() < touchUntil) consume(event);
		},
		capture,
	);
	return cancel;
}
