<script setup lang="ts">
	import { useFileManagerServices } from '../file-manager-services.js';

	import { computed, useId } from 'vue';
	import { UiDialog } from 'nexus-terminal/browser/ui';
	import FingerprintRows, { type IdentityRow } from './FingerprintRows.vue';

	const props = defineProps<{
		open: boolean;
		title: string;
		closeLabel: string;
		address?: { host: string; port: number; label: string };
		fingerprints: readonly IdentityRow[];
		warning?: string;
		hint?: string;
		closeDisabled?: boolean;
	}>();
	const { network } = useFileManagerServices();
	const emit = defineEmits<{ cancel: [] }>();
	const warningId = useId();
	const hintId = useId();
	const endpoint = computed(() => {
		if (!props.address) return;
		return network.formatEndpoint(props.address);
	});
</script>

<template>
	<UiDialog
		:open="open"
		:title="title"
		:close-label="closeLabel"
		:close-disabled="closeDisabled"
		:close-on-interact-outside="false"
		:aria-describedby="[warning && warningId, hint && hintId].filter(Boolean).join(' ') || undefined"
		:resizable="false"
		class="file-manager-identity-dialog"
		@update:open="!$event && emit('cancel')"
	>
		<div class="server-identity">
			<dl v-if="address" class="server-identity__endpoint">
				<dt>{{ address.label }}</dt>
				<dd data-ui-selection="text">
					<bdi dir="ltr">{{ endpoint }}</bdi>
				</dd>
			</dl>
			<p v-if="warning" :id="warningId" class="server-identity__warning">{{ warning }}</p>
			<p v-if="hint" :id="hintId" class="server-identity__hint">{{ hint }}</p>
			<FingerprintRows :rows="fingerprints" />
		</div>
		<template #footer><slot name="footer" /></template>
	</UiDialog>
</template>

<style scoped>
	:global(.file-manager-identity-dialog) {
		--ui-dialog-width: 496px;
		--ui-dialog-footer-gap: 8px;
	}

	.server-identity {
		display: grid;
		gap: 12px;
		min-width: 0;
		overflow-wrap: anywhere;
		container-type: inline-size;
	}
	.server-identity__endpoint {
		display: grid;
		grid-template-columns: fit-content(50%) minmax(0, 1fr);
		align-items: baseline;
		gap: 12px;
		margin: 0;
		padding-block: 3px;
		color: var(--ui-muted);
		font-size: 13px;
	}
	.server-identity__endpoint dd {
		margin: 0;
		color: var(--ui-text);
		font-weight: 550;
		font-variant-numeric: tabular-nums;
		text-align: end;
	}
	.server-identity__warning {
		margin: 0;
		padding: 8px 10px;
		border: 1px solid color-mix(in srgb, var(--ui-warning) 28%, var(--ui-border));
		border-radius: var(--ui-control-radius, 9px);
		background: color-mix(in srgb, var(--ui-warning) 11%, var(--ui-surface));
		font-size: 12px;
		line-height: 1.5;
	}
	.server-identity__hint {
		margin: 0;
		color: var(--ui-muted);
		font-size: 12px;
		line-height: 1.5;
	}
	:global(.file-manager-identity-dialog [data-ui-part='dialog-footer'] [data-ui='button']) {
		--ui-button-padding-inline: 5px;
		align-self: stretch;
		height: auto;
		padding-block: 5px;
		line-height: 1.25;
		white-space: normal;
	}
</style>
