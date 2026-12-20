<script setup lang="ts">
	import { useNetwork } from '../network.js';

	import { ChevronDown } from '@lucide/vue';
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
		details?: { label: string; rows: readonly IdentityRow[] };
	}>();
	const network = useNetwork();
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
		:aria-describedby="[warning && warningId, hint && hintId].filter(Boolean).join(' ') || undefined"
		:resizable="false"
		class="remote-desktop-identity-dialog"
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
			<details v-if="details?.rows.length" class="server-identity__details">
				<summary>{{ details.label }}<ChevronDown :size="16" aria-hidden="true" /></summary>
				<dl class="server-identity__details-rows">
					<template v-for="{ label, value } in details.rows" :key="label">
						<dt>{{ label }}</dt>
						<dd data-ui-selection="text">{{ value }}</dd>
					</template>
				</dl>
			</details>
		</div>
		<template #footer><slot name="footer" /></template>
	</UiDialog>
</template>

<style scoped>
	:global(.remote-desktop-identity-dialog) {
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
	.server-identity__details {
		border-block-start: 1px solid var(--ui-border-subtle, var(--ui-border));
	}
	.server-identity__details summary {
		display: flex;
		align-items: center;
		justify-content: space-between;
		min-height: 40px;
		padding-inline: 2px;
		font-size: 13px;
		font-weight: 600;
		list-style: none;
		cursor: pointer;
	}
	.server-identity__details summary::-webkit-details-marker {
		display: none;
	}
	.server-identity__details summary:focus-visible {
		outline: 1px solid var(--ui-primary);
		outline-offset: -1px;
		border-radius: var(--ui-control-radius, 9px);
	}
	.server-identity__details summary svg {
		color: var(--ui-muted);
	}
	.server-identity__details[open] summary svg {
		transform: rotate(180deg);
	}
	.server-identity__details-rows {
		display: grid;
		grid-template-columns: fit-content(40%) minmax(0, 1fr);
		gap: 6px 12px;
		margin: 0;
		padding: 10px 12px;
		border-radius: var(--ui-control-radius, 9px);
		background: color-mix(in srgb, var(--ui-text) 4%, var(--ui-surface));
		font-size: 12px;
		line-height: 1.5;
	}
	.server-identity__details-rows dt {
		color: var(--ui-muted);
	}
	.server-identity__details-rows dd {
		min-width: 0;
		margin: 0;
	}
	@container (width < 320px) {
		.server-identity__details-rows {
			grid-template-columns: minmax(0, 1fr);
			gap: 2px;
		}
		.server-identity__details-rows dd + dt {
			margin-block-start: 8px;
		}
	}
	:global(.remote-desktop-identity-dialog [data-ui-part='dialog-footer'] [data-ui='button']) {
		--ui-button-padding-inline: 5px;
		align-self: stretch;
		height: auto;
		padding-block: 5px;
		line-height: 1.25;
		white-space: normal;
	}
</style>
