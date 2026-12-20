<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useElementHover, useIntersectionObserver } from '@vueuse/core';
	import type { BackgroundSettings } from '../../shared/workspace-background-types';
	import TerminalBackgroundLayer from './TerminalBackgroundLayer.vue';

	const props = defineProps<{
		settings: BackgroundSettings;
		imageUrl?: string;
		html: string;
		preview?: number;
		animated: boolean;
		active: boolean;
		selected: boolean;
	}>();

	const stage = ref<HTMLElement>();
	const inView = ref(false);
	const hovered = useElementHover(stage, { delayEnter: 140 });

	// Background position is based on the original preset order, even when filtered.
	const poster = computed(() =>
		props.preview === undefined
			? undefined
			: {
					backgroundImage: 'var(--workspace-preview-image)',
					backgroundSize: '200% var(--workspace-preview-height)',
					backgroundPosition: (props.imageUrl ? '100% ' : '0% ') + props.preview * 100 + '%',
				},
	);

	useIntersectionObserver(
		stage,
		([entry]) => {
			inView.value = !!entry?.isIntersecting;
		},
		{ rootMargin: '80px' },
	);

	const previewSettings = computed<BackgroundSettings>(() => ({
		...props.settings,
		enabled: true,
		overlay: Math.min(props.settings.overlay, 0.45),
	}));

	const running = computed(() => props.animated && (props.selected || hovered.value));
</script>

<template>
	<div ref="stage" class="workspace-background-preset-stage">
		<TerminalBackgroundLayer
			v-if="active && inView"
			:settings="previewSettings"
			:image-url="imageUrl"
			:html="html"
			:animated="running"
			:poster="poster"
			:active="active && inView"
		/>
		<span class="workspace-background-preset-sample" aria-hidden="true">nexus ~ $</span>
	</div>
</template>
