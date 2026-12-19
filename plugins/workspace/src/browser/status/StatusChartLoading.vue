<script setup lang="ts">
	import type { WorkspaceI18n } from '../workspace-i18n';
	const props = defineProps<{ i18n: WorkspaceI18n }>();

	defineOptions({ inheritAttrs: false });
	const { t } = props.i18n;
</script>

<template>
	<div class="history-chart-loading" role="status" aria-busy="true" :aria-label="t('monitor.loading')" />
</template>

<style scoped>
	.history-chart-loading {
		position: relative;
		display: grid;
		flex: 1 1 0;
		place-items: center;
		min-width: 0;
		min-height: 0;
		overflow: hidden;
	}

	.history-chart-loading::before {
		position: absolute;
		inset: 0 4px 14px 2px;
		background: linear-gradient(to bottom, var(--ui-border) 1px, transparent 1px) 0 0 / 100% 25%;
		content: '';
		pointer-events: none;
		opacity: 0.3;
	}

	@keyframes status-chart-loading-pulse {
		0%,
		100% {
			opacity: 0.2;
		}
		50% {
			opacity: 0.45;
		}
	}

	@media (prefers-reduced-motion: no-preference) {
		html:not([data-ui-motion='reduced']) .history-chart-loading::before {
			animation: status-chart-loading-pulse calc(1.8s * var(--ui-motion-scale, 1)) ease-in-out infinite;
		}
	}
</style>
