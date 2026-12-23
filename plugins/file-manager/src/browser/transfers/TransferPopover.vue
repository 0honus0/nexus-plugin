<script setup lang="ts">
	import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
	import { computed, inject, useId, useTemplateRef, watch } from 'vue';
	import { UiTransition } from 'nexus-terminal/browser/ui';
	import { transferPopoverKey } from './transfer-view';

	defineProps({
		title: String,
		description: String,
	});
	const open = defineModel({ type: Boolean, default: false });
	const trigger = useTemplateRef('trigger');
	const portal = computed(() => trigger.value?.$el?.closest?.('[data-ui="dialog"]') ?? undefined);
	const titleId = useId();
	const descriptionId = useId();
	const register = inject(transferPopoverKey, undefined);
	watch(
		open,
		(visible, _, onCleanup) => {
			if (visible && register)
				onCleanup(
					register(() => {
						open.value = false;
					}),
				);
		},
		{ flush: 'sync' },
	);
</script>

<template>
	<PopoverRoot v-model:open="open" :modal="false">
		<PopoverTrigger ref="trigger" as-child>
			<slot name="trigger" />
		</PopoverTrigger>
		<PopoverPortal :to="portal">
			<UiTransition preset="fade">
				<PopoverContent
					v-if="open"
					force-mount
					as-child
					side="bottom"
					align="end"
					:side-offset="8"
					:collision-padding="12"
				>
					<div
						class="workspace-transfer-popover"
						:aria-labelledby="titleId"
						:aria-describedby="description ? descriptionId : undefined"
					>
						<h4 :id="titleId" dir="auto">{{ title }}</h4>
						<p v-if="description" :id="descriptionId" dir="auto">{{ description }}</p>
						<slot />
					</div>
				</PopoverContent>
			</UiTransition>
		</PopoverPortal>
	</PopoverRoot>
</template>

<style>
	.workspace-transfer-popover {
		z-index: var(--ui-menu-z-index, 110);
		display: grid;
		inline-size: 238px;
		max-inline-size: var(--reka-popover-content-available-width, calc(100vw - 24px));
		max-block-size: min(240px, var(--reka-popover-content-available-height, calc(100dvh - 24px)));
		gap: 7px;
		padding: 12px 14px;
		overflow: auto;
		overscroll-behavior: contain;
		border: 1px solid color-mix(in srgb, var(--ui-primary) 16%, var(--ui-border));
		border-radius: 15px;
		background: var(--ui-surface-glass-strong, var(--ui-menu-background, var(--ui-surface)));
		backdrop-filter: blur(20px) saturate(165%);
		-webkit-backdrop-filter: blur(20px) saturate(165%);
		color: var(--ui-text);
		box-shadow: var(--ui-menu-shadow, 0 12px 32px rgb(0 0 0 / 20%));
	}
	.workspace-transfer-popover h4,
	.workspace-transfer-popover p {
		margin: 0;
		line-height: 1.5;
		overflow-wrap: anywhere;
	}
	.workspace-transfer-popover h4 {
		font-size: 13px;
		font-weight: 560;
	}
	.workspace-transfer-popover p {
		color: var(--history-meta, var(--ui-muted));
		font-size: 12px;
		user-select: text;
	}
	@media (pointer: coarse) {
		.workspace-transfer-popover [data-ui='button'] {
			--ui-button-height: var(--ui-control-height-touch, 44px);
		}
	}
</style>
