import { useEventListener } from '@vueuse/core';
import { toValue, watch } from 'vue';

/** Shared physical-wheel/trackpad normalization; callers retain their own navigation policy. */
function wheelPixels(event, element) {
	const unit =
		event.deltaMode === 2
			? element.clientHeight
			: event.deltaMode === 1
				? parseFloat(getComputedStyle(element).fontSize) || 16
				: 1;
	return { x: event.deltaX * unit, y: event.deltaY * unit };
}

/** Local scaling only; ordinary wheel events remain owned by the embedded application. */
export function useInputScale(options) {
	let amount = 0,
		last = 0,
		baseline;

	// 手势的余量和起始比例只属于当前启用的视图，切换后等待新的手势。
	watch(
		[() => toValue(options.target), () => options.enabled?.()],
		() => {
			amount = 0;
			baseline = undefined;
		},
		{ flush: 'sync' },
	);

	function setScale(value) {
		if (!Number.isFinite(value) || options.enabled?.() === false) return;
		const next = Number(Math.max(options.min, Math.min(options.max, value)).toFixed(options.precision ?? 0));
		if (next === options.value.value) return;
		options.value.value = next;
		options.onChange?.(next);
	}

	useEventListener(
		options.target,
		'wheel',
		(event) => {
			const target = toValue(options.target);
			if (
				!target ||
				event.currentTarget !== target ||
				event.defaultPrevented ||
				!event.ctrlKey ||
				options.enabled?.() === false
			)
				return;
			const delta = wheelPixels(event, target).y;
			if (!Number.isFinite(delta) || !delta) return;
			event.preventDefault();
			if (options.capture) event.stopPropagation();
			const now = performance.now();
			if (now - last > 220 || Math.sign(delta) !== Math.sign(amount)) amount = 0;
			last = now;
			amount += delta;
			const steps = Math.floor(Math.abs(amount) / 72);
			if (!steps) return;
			const direction = Math.sign(amount);
			amount -= direction * steps * 72;
			setScale(options.value.value - direction * Math.min(3, steps) * (options.step ?? 1));
		},
		{ capture: options.capture ?? false, passive: false },
	);
	return {
		setScale,

		beginPinch() {
			baseline = options.enabled?.() === false ? undefined : options.value.value;
		},

		pinch(ratio) {
			if (baseline !== undefined && ratio > 0) setScale(baseline * ratio);
		},
	};
}
