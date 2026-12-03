import type { MaybeRefOrGetter, Ref } from 'vue';

export interface InputScaleOptions {
	target: MaybeRefOrGetter<HTMLElement | undefined>;
	value: Ref<number>;
	min: number;
	max: number;
	step?: number;
	precision?: number;
	enabled?: () => boolean;
	onChange?: (value: number) => void;
}

export interface InputScaleApi {
	setScale(value: number): void;
	beginPinch(): void;
	pinch(ratio: number): void;
}

export function useInputScale(options: InputScaleOptions): InputScaleApi;
