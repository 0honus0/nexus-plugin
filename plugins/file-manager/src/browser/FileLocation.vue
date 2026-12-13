<script setup lang="ts">
	import { UiButton, UiTransition } from 'nexus-terminal/browser/ui';
	import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
	import { computed, ref, watch } from 'vue';

	const props = defineProps<{
		address: string;
		path: string;
		label: string;
		copyLabel: string;
		visible: boolean;
	}>();
	const emit = defineEmits<{ copy: [] }>();
	const open = ref(false);
	const portal = computed(() => {
		const fullscreen = open.value && document.fullscreenElement;
		return fullscreen instanceof HTMLElement ? fullscreen : undefined;
	});

	function copyPath() {
		if (!open.value || !props.visible) return;
		emit('copy');
		open.value = false;
	}

	watch(
		() => props.visible,
		(visible) => {
			if (!visible) open.value = false;
		},
	);
</script>

<template>
	<PopoverRoot v-model:open="open" :modal="false">
		<PopoverTrigger as-child>
			<UiButton
				class="file-location-trigger"
				appearance="ghost"
				density="compact"
				:aria-label="label + ' · ' + address"
			>
				<bdi class="file-location-trigger__address">{{ address }}</bdi>
			</UiButton>
		</PopoverTrigger>
		<PopoverPortal :to="portal">
			<UiTransition preset="fade">
				<PopoverContent
					v-if="open"
					force-mount
					class="file-location-popover"
					side="top"
					align="start"
					:side-offset="6"
					:collision-padding="10"
				>
					<UiButton
						class="file-location-popover__path"
						appearance="ghost"
						:aria-label="copyLabel + ' · ' + path"
						@click="copyPath"
					>
						<span class="file-location-popover__text" dir="ltr">{{ path }}</span>
					</UiButton>
				</PopoverContent>
			</UiTransition>
		</PopoverPortal>
	</PopoverRoot>
</template>

<style scoped>
	.file-location-trigger {
		--ui-button-padding-inline: 6px;
		--ui-button-text: var(--ui-muted);
		--ui-button-font-size: 12px;
		--ui-button-font-weight: 400;
		--ui-button-radius: 6px;
		--ui-button-border: color-mix(in srgb, var(--ui-text) 14%, var(--ui-border));
		flex: 0 1 auto;
		min-width: 0;
		font-variant-numeric: tabular-nums;
	}
	.file-location-trigger :deep([data-ui-part='button-content']),
	.file-location-trigger__address {
		min-width: 0;
	}
	.file-location-trigger__address {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	:global(.file-location-popover) {
		z-index: var(--ui-menu-z-index, 110);
		inline-size: max-content;
		max-inline-size: min(360px, var(--reka-popover-content-available-width, calc(100vw - 20px)));
		max-block-size: min(240px, var(--reka-popover-content-available-height, calc(100dvh - 20px)));
		padding: 3px;
		overflow: auto;
		overscroll-behavior: contain;
		border: 1px solid var(--ui-menu-border, var(--ui-border));
		border-radius: var(--ui-menu-radius, 10px);
		background: var(--ui-menu-background, var(--ui-surface));
		box-shadow: var(--ui-menu-shadow, 0 8px 24px rgb(0 0 0 / 18%));
	}
	.file-location-popover__path {
		--ui-button-height: 34px;
		--ui-button-padding-inline: 8px;
		--ui-button-radius: 6px;
		--ui-button-font-size: 13px;
		--ui-button-font-weight: 400;
		width: 100%;
		height: auto;
		min-width: 0;
		justify-content: flex-start;
		padding-block: 6px;
		white-space: normal;
		text-align: start;
	}
	.file-location-popover__path :deep([data-ui-part='button-content']) {
		min-width: 0;
	}
	.file-location-popover__text {
		line-height: 1.5;
		overflow-wrap: anywhere;
		white-space: pre-wrap;
	}
	@container file-preview (max-width: 560px) {
		.file-location-trigger {
			--ui-button-height: 32px;
		}
	}
</style>
