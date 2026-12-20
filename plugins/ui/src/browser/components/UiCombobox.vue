<script setup lang="ts">
	import { computed, onMounted, ref, useTemplateRef, watch } from 'vue';
	import { Check, ChevronDown } from '@lucide/vue';
	import {
		ComboboxRoot,
		ComboboxAnchor,
		ComboboxInput,
		ComboboxTrigger,
		ComboboxContent,
		ComboboxViewport,
		ComboboxPortal,
		ComboboxItem,
		ComboboxItemIndicator,
	} from 'reka-ui';
	import type { UiComboboxOption, UiComboboxProps } from '../component-types.js';

	const props = withDefaults(defineProps<UiComboboxProps>(), { searchable: true });
	const model = defineModel<string | string[]>();
	const open = defineModel<boolean>('open', { default: false });
	const query = defineModel<string>('query', { default: '' });
	const emit = defineEmits<{
		select: [value: string, event: Event];
		escape: [event: Event];
		interactOutside: [event: Event];
	}>();
	defineSlots<{
		leading?: () => unknown;
		trigger?: () => unknown;
		option?: (props: { option: UiComboboxOption }) => unknown;
		actions?: (props: { option: UiComboboxOption }) => unknown;
		empty?: () => unknown;
	}>();
	const container = useTemplateRef<HTMLElement>('container');
	const portal = ref<HTMLElement>();
	onMounted(() => {
		portal.value = container.value?.closest<HTMLElement>('[role="dialog"]') ?? document.body;
	});
	watch(
		() => props.disabled,
		(disabled) => {
			if (disabled) open.value = false;
		},
	);

	function display(value: unknown) {
		if (typeof value !== 'string') return '';
		return props.options.find((option) => option.value === value)?.label ?? value;
	}

	const choices = computed(() => {
		if (props.manualFilter || !props.searchable || !query.value || query.value === display(model.value))
			return props.options;
		const search = query.value.trim().normalize('NFKC').toLowerCase();
		return props.options.filter((option) => option.label.normalize('NFKC').toLowerCase().includes(search));
	});

	function focus() {
		container.value?.querySelector('input')?.focus({ preventScroll: true });
	}

	defineExpose({ focus });

	function escape(event: Event) {
		emit('escape', event);
		if (!event.defaultPrevented && open.value) {
			event.preventDefault();
			event.stopPropagation();
			open.value = false;
			if (!props.preserveQuery) query.value = display(model.value);
		}
	}
</script>
<template>
	<div ref="container" class="extension-combo" data-ui="combobox">
		<ComboboxRoot
			v-model="model"
			v-model:open="open"
			:multiple="multiple"
			:disabled="disabled"
			:reset-search-term-on-select="!preserveQuery"
			:reset-search-term-on-blur="!preserveQuery"
			ignore-filter
			:open-on-focus="openOnFocus"
			open-on-click
			loop
		>
			<ComboboxAnchor class="extension-combo__field" data-ui-part="combobox-field">
				<slot name="leading" />
				<ComboboxInput
					:id="inputId"
					v-model="query"
					data-ui-part="combobox-input"
					class="extension-combo__input"
					:display-value="display"
					:readonly="!searchable"
					:aria-label="label"
					:aria-describedby="describedBy"
					:maxlength="maxlength"
					:placeholder="placeholder"
					spellcheck="false"
					@keydown.esc="escape"
				/>
				<ComboboxTrigger v-if="$slots.trigger" as-child :aria-label="triggerLabel ?? label">
					<slot name="trigger" />
				</ComboboxTrigger>
				<ComboboxTrigger v-else class="extension-combo__toggle" :aria-label="triggerLabel ?? label">
					<ChevronDown :size="15" aria-hidden="true" />
				</ComboboxTrigger>
			</ComboboxAnchor>
			<ComboboxPortal :to="portal" :disabled="!portal">
				<ComboboxContent
					class="extension-combo__menu"
					data-ui-part="combobox-menu"
					position="popper"
					align="start"
					:side-offset="6"
					:collision-padding="12"
					:aria-label="triggerLabel ?? label"
					:aria-busy="busy"
					@escape-key-down="escape"
					@interact-outside="emit('interactOutside', $event)"
				>
					<ComboboxViewport>
						<div v-for="option in choices" :key="option.value" class="extension-combo__row">
							<ComboboxItem
								:value="option.value"
								:disabled="option.disabled"
								:text-value="option.label"
								class="extension-combo__option"
								data-ui-part="combobox-option"
								:aria-label="option.label"
								@select="emit('select', option.value, $event)"
							>
								<slot name="option" :option="option">
									<span class="extension-combo__label">{{ option.label }}</span>
									<ComboboxItemIndicator
										><Check :size="14" aria-hidden="true"
									/></ComboboxItemIndicator>
								</slot>
							</ComboboxItem>
							<slot name="actions" :option="option" />
						</div>
						<slot v-if="!choices.length" name="empty" />
					</ComboboxViewport>
				</ComboboxContent>
			</ComboboxPortal>
		</ComboboxRoot>
	</div>
</template>

<style scoped>
	.extension-combo {
		min-width: 0;
	}
	.extension-combo__field {
		display: flex;
		align-items: center;
		box-sizing: border-box;
		gap: var(--ui-control-gap, 8px);
		height: var(--ui-select-height, var(--ui-control-height, 36px));
		padding-inline: var(--ui-control-padding-inline, 13px);
		border: 1px solid
			var(
				--ui-select-border,
				light-dark(
					color-mix(in srgb, var(--ui-primary) 14%, var(--ui-border)),
					color-mix(in srgb, var(--ui-primary) 20%, rgba(255, 255, 255, 0.12))
				)
			);
		border-radius: var(--ui-select-radius, 999px);
		background: var(
			--ui-select-background,
			light-dark(
				color-mix(in srgb, white 82%, var(--ui-surface)),
				color-mix(in srgb, var(--ui-surface) 82%, transparent)
			)
		);
		color: var(--ui-select-text, var(--ui-text));
		font-size: var(--ui-select-font-size, var(--ui-control-font-size, 13px));
		box-shadow: var(
			--ui-select-trigger-shadow,
			0 2px 8px -4px light-dark(rgba(48, 36, 84, 0.1), rgba(0, 0, 0, 0.32))
		);
		transition:
			box-shadow var(--ui-motion-duration, 140ms) ease,
			border-color var(--ui-motion-duration, 140ms) ease;
	}
	.extension-combo__field:focus-within {
		border-color: color-mix(in srgb, var(--ui-primary) 56%, var(--ui-border));
		box-shadow: 0 0 0 3px color-mix(in srgb, var(--ui-primary) 12%, transparent);
	}
	.extension-combo__field:has(input:disabled),
	.extension-combo__option[data-disabled] {
		opacity: 0.55;
		cursor: not-allowed;
	}
	.extension-combo__input {
		flex: 1;
		min-width: 0;
		align-self: stretch;
		padding: 0;
		border: 0;
		background: transparent;
		color: inherit;
		font: inherit;
		user-select: text;
		outline: 0;
	}
	.extension-combo__input::placeholder {
		color: var(--ui-muted);
	}
	.extension-combo__toggle {
		all: unset;
		display: flex;
		align-items: center;
		align-self: stretch;
		color: var(--ui-muted);
		cursor: pointer;
		transition: transform var(--ui-motion-duration, 140ms) ease;
	}
	.extension-combo__toggle[data-state='open'] {
		transform: rotate(180deg);
		color: var(--ui-primary);
	}
	/* Reka forwards the menu class through a portal outside the scoped root. */
	:global(.extension-combo__menu) {
		z-index: var(--ui-select-z-index, 120);
		box-sizing: border-box;
		width: var(--reka-combobox-trigger-width);
		max-width: var(--reka-combobox-content-available-width);
		max-height: min(320px, var(--reka-combobox-content-available-height));
		overflow: auto;
		padding: 5px;
		border: 1px solid var(--ui-select-border, var(--ui-border));
		border-radius: var(--ui-select-menu-radius, 14px);
		background: var(
			--ui-select-menu-background,
			light-dark(
				color-mix(in srgb, white 88%, var(--ui-surface)),
				color-mix(in srgb, var(--ui-surface) 90%, #14111d)
			)
		);
		color: var(--ui-select-text, var(--ui-text));
		box-shadow: var(--ui-select-shadow, var(--ui-shadow-overlay, 0 8px 24px #0002));
		font-size: var(--ui-select-option-font-size, 13px);
	}
	.extension-combo__row,
	.extension-combo__option {
		display: flex;
		align-items: center;
		min-width: 0;
		gap: 6px;
	}
	.extension-combo__row {
		border-radius: 9px;
	}
	.extension-combo__option {
		flex: 1;
		min-height: var(--ui-select-option-height, 34px);
		box-sizing: border-box;
		padding: 6px 10px;
		outline: 0;
		cursor: pointer;
	}
	.extension-combo__label {
		flex: 1;
		overflow-wrap: anywhere;
	}
	.extension-combo__row:has([data-state='checked']) {
		color: var(--ui-primary);
		background: color-mix(in srgb, var(--ui-primary) 10%, transparent);
	}
	.extension-combo__row:has([data-highlighted]),
	.extension-combo__row:focus-within {
		background: color-mix(in srgb, var(--ui-primary) 14%, transparent);
	}
</style>
