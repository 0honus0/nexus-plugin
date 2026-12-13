<script setup lang="ts">
	import { UiButton } from 'nexus-terminal/browser/ui';
	import type { NavigationItem } from './presentation-types';
	defineProps<{
		items: NavigationItem[];
		label: string;
	}>();
</script>
<template>
	<nav class="workspace-navigation" data-placement="bottom" :aria-label="label">
		<UiButton
			v-for="item in items"
			:key="item.id"
			appearance="ghost"
			icon-only
			:aria-label="item.label"
			:title="item.label"
			:aria-pressed="item.active"
			:disabled="item.disabled"
			:data-action="item.id"
			@pointerdown="item.id === 'keyboard' && $event.preventDefault()"
			@click="item.run?.()"
			><component :is="item.icon" :size="18" aria-hidden="true"
		/></UiButton>
		<slot />
	</nav>
</template>
