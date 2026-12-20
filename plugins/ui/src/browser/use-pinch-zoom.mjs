import { useEventListener } from '@vueuse/core';
import { watch } from 'vue';

export function usePinchZoom(target, begin, zoom) {
	let distance = 0;

	const reset = () => {
		distance = 0;
	};

	watch(target, reset, { flush: 'sync' });

	function separation(touches) {
		const first = touches[0];
		const second = touches[1];
		return Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
	}

	useEventListener(
		target,
		'touchstart',
		(event) => {
			distance = 0;
			if (event.currentTarget !== target.value || event.defaultPrevented || event.touches.length !== 2) return;
			// touches spans the document. A second finger in another pane must not zoom this one.
			for (const touch of event.touches) {
				if (touch.target !== event.currentTarget && !event.currentTarget.contains(touch.target)) return;
			}
			distance = separation(event.touches);
			if (!distance) return;
			begin();
			event.preventDefault();
		},
		{ passive: false },
	);
	useEventListener(
		target,
		'touchmove',
		(event) => {
			if (
				!distance ||
				event.currentTarget !== target.value ||
				event.defaultPrevented ||
				event.touches.length !== 2
			)
				return reset();
			event.preventDefault();
			zoom(separation(event.touches) / distance);
		},
		{ passive: false },
	);
	useEventListener(target, ['touchend', 'touchcancel'], reset, { capture: true });
}
