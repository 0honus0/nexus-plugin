<script setup lang="ts">
	defineProps<{ host: string; port: number }>();
</script>

<template>
	<bdi class="connection-endpoint__address" dir="ltr" :title="`${host}:${port}`">
		<span class="connection-endpoint__host">{{ host }}</span><span class="connection-endpoint__port"
			>:{{ port }}</span
		>
	</bdi>
</template>

<style scoped>
	.connection-endpoint__address {
		display: flex;
		min-width: 0;
		font-family: var(--ui-font-family, system-ui, sans-serif);
		font-size: 12px;
		font-variant-numeric: tabular-nums;
		line-height: normal;
		color: var(--ui-muted);
		white-space: nowrap;
	}
	.connection-endpoint__host {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.connection-endpoint__port {
		flex: none;
	}
</style>
