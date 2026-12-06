<script setup lang="ts">
	defineProps<{ host: string; port: number; protocol?: string }>();
</script>

<template>
	<span class="connection-endpoint">
		<span v-if="protocol" class="connection-endpoint__protocol">{{ protocol }}</span>
		<bdi class="connection-endpoint__address" dir="ltr" :title="`${host}:${port}`">
			<span class="connection-endpoint__host">{{ host }}</span><span class="connection-endpoint__port"
				>:{{ port }}</span
			>
		</bdi>
	</span>
</template>

<style scoped>
	.connection-endpoint {
		display: flex;
		align-items: baseline;
		min-width: 0;
		gap: 7px;
		font-family: var(--ui-font-family, system-ui, sans-serif);
		font-size: 12px;
		font-variant-numeric: normal;
		line-height: normal;
		color: var(--ui-muted);
	}
	.connection-endpoint__protocol {
		flex: none;
		color: var(--connection-endpoint-accent, var(--ui-app-blue, var(--ui-primary)));
		font-size: 10px;
		font-weight: 700;
		letter-spacing: 0.035em;
	}
	.connection-endpoint__address {
		display: flex;
		min-width: 0;
		font-variant-numeric: tabular-nums;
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
