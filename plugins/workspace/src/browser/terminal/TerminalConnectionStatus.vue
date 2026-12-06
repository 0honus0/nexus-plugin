<script setup lang="ts">
	import { computed, watch } from 'vue';
	import { UiDialog } from 'nexus-terminal/browser/ui';
	import { useWorkspaceCatalog } from '../catalog/workspace-catalog';
	import type { SessionTransport } from '../use-session-transport';
	import type { WorkspaceI18n } from '../workspace-i18n';
	const props = defineProps<{ i18n: WorkspaceI18n; transport: SessionTransport; predictionEnabled: boolean }>();
	const open = defineModel<boolean>('open', { default: false });
	const catalog = useWorkspaceCatalog();
	const predictionActive = computed(() => props.transport.canInput.value && props.predictionEnabled);
	const predictionStatus = computed(() => {
		const automatic = catalog.state.value.preferences.localEcho === 'auto';
		if (automatic)
			return props.i18n.t(
				predictionActive.value ? 'connectionStatus.autoEnabled' : 'connectionStatus.autoDisabled',
			);
		return props.i18n.t(predictionActive.value ? 'connectionStatus.enabled' : 'connectionStatus.disabled');
	});

	function formatLatency(ms?: number | null) {
		return ms == null ? '—' : props.i18n.t('connectionStatus.milliseconds', { value: props.i18n.n(ms) });
	}

	watch(
		[open, () => props.transport.attached.value, () => props.transport.generation.value],
		([visible, attached], _, onCleanup) => {
			if (!visible || !attached) return;
			props.transport.measureLatency();
			const interval = setInterval(props.transport.measureLatency, 5000);
			onCleanup(() => clearInterval(interval));
		},
	);
</script>

<template>
	<UiDialog
		v-model:open="open"
		:title="i18n.t('connectionStatus.title')"
		:close-label="i18n.t('close')"
		size="sm"
		:modal="false"
		:resizable="false"
	>
		<dl class="terminal-connection-metrics">
			<div>
				<dt>{{ i18n.t('connectionStatus.clientHop') }}</dt>
				<dd>{{ formatLatency(transport.latency.value?.clientMs) }}</dd>
			</div>
			<div>
				<dt>{{ i18n.t('connectionStatus.sshHop') }}</dt>
				<dd>{{ formatLatency(transport.latency.value?.sshMs) }}</dd>
			</div>
			<div>
				<dt>{{ i18n.t('general.localEcho') }}</dt>
				<dd :data-enabled="predictionActive || undefined">{{ predictionStatus }}</dd>
			</div>
		</dl>
	</UiDialog>
</template>

<style scoped>
	.terminal-connection-metrics {
		margin: 0;
		font-size: 13px;
	}
	.terminal-connection-metrics > div {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		min-height: 38px;
		gap: 10px;
		padding-block: 5px;
	}
	.terminal-connection-metrics > div + div {
		border-block-start: 1px solid var(--ui-border-subtle, var(--ui-border));
	}
	.terminal-connection-metrics dd {
		margin: 0;
		font-variant-numeric: tabular-nums;
		font-weight: 600;
		white-space: nowrap;
	}
	.terminal-connection-metrics dd[data-enabled] {
		color: var(--ui-success);
	}
</style>
