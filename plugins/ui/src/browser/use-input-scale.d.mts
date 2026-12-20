import type { MaybeRefOrGetter, Ref } from 'vue';

export interface InputScaleOptions {
	target: MaybeRefOrGetter<HTMLElement | null | undefined>;
	value: Ref<number>;
	min: number;
	max: number;
	step?: number;
	precision?: number;
	enabled?: () => boolean;
	/** 嵌入视图需要在子节点消费 Ctrl+滚轮前拦截时显式启用。 */
	capture?: boolean;
	onChange?: (value: number) => void;
}

export interface InputScaleApi {
	setScale(value: number): void;
	beginPinch(): void;
	pinch(ratio: number): void;
}

export function useInputScale(options: InputScaleOptions): InputScaleApi;
