import { computed, ref, type Ref } from 'vue';
import { useInputScale } from '../../../../../shared/browser/composables/use-input-scale.mjs';

export function useFileScale(
	target: Ref<HTMLElement | undefined>,
	current: () => number | undefined,
	changed: (value: number) => void,
) {
	const fallback = ref(1);
	const scale = computed({
		get: () => current() ?? fallback.value,

		set(value: number) {
			fallback.value = value;
			changed(value);
		},
	});
	const inputScale = useInputScale({ target, value: scale, min: 0.65, max: 1.6, step: 0.1, precision: 2 });
	const style = computed(() => ({
		width: `${100 / scale.value}%`,
		height: `${100 / scale.value}%`,
		flex: '0 0 auto',
		transform: `scale(${scale.value})`,
		transformOrigin: 'top left',
	}));
	return { scale, style, inputScale };
}
