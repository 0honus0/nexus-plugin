<script setup lang="ts">
	import { UiInput } from 'nexus-terminal/browser/ui';
	import { computed, ref, watch } from 'vue';
	import { ThemeColorSchema } from './theme-preferences.js';

	defineProps<{ id: string; pickerLabel: string }>();
	const color = defineModel<string>({ required: true });
	const draft = ref(color.value);
	const parsed = computed(() => {
		const normalized = draft.value.trim().toLowerCase();
		return ThemeColorSchema.safeParse(normalized.startsWith('#') ? normalized : '#' + normalized);
	});
	watch(color, (value) => (draft.value = value));

	function update(value: string): void {
		draft.value = value;
		const result = parsed.value;
		if (result.success) color.value = result.data;
	}

	function resetDraft(): void {
		draft.value = color.value;
	}
</script>

<template>
	<div class="theme-color">
		<input
			class="theme-color__picker"
			type="color"
			:aria-label="pickerLabel"
			:data-ui-tooltip="pickerLabel"
			:value="color"
			@input="update(($event.target as HTMLInputElement).value)"
		/>
		<UiInput
			:id="id"
			:model-value="draft"
			:invalid="!parsed.success"
			placeholder="#RRGGBB"
			autocomplete="off"
			autocapitalize="off"
			:spellcheck="false"
			maxlength="7"
			@update:model-value="update"
			@blur="resetDraft"
		/>
	</div>
</template>

<style scoped>
	.theme-color {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
	}
	.theme-color__picker {
		flex: none;
		width: 36px;
		height: var(--ui-control-height-default, 36px);
		padding: 4px;
		border: 1px solid var(--ui-border);
		border-radius: var(--ui-control-radius, 9px);
		background: var(--ui-surface);
		cursor: pointer;
	}
	.theme-color__picker:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: 2px;
	}
	.theme-color__picker::-webkit-color-swatch-wrapper {
		padding: 0;
	}
	.theme-color__picker::-webkit-color-swatch {
		border: 0;
		border-radius: 4px;
	}
	.theme-color__picker::-moz-color-swatch {
		border: 0;
		border-radius: 4px;
	}
</style>
