import type { Ref } from 'vue';

export function usePinchZoom(
	target: Readonly<Ref<HTMLElement | null | undefined>>,
	begin: () => void,
	zoom: (ratio: number) => void,
): void;
