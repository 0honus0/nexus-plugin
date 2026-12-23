<script setup lang="ts">
	import { HardDriveDownload, HardDriveUpload, MonitorDown, MonitorUp } from '@lucide/vue';
	import { computed } from 'vue';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import type { TransferEndpoint, TransferReceiver } from './transfer-view';

	const props = defineProps<{
		source: TransferEndpoint;
		receivers: readonly TransferReceiver[];
		i18n: FileManagerI18n;
	}>();
	const { t } = props.i18n;
	const sendingIcons = { local: MonitorUp, server: HardDriveUpload };
	const receivingIcons = { local: MonitorDown, server: HardDriveDownload };
	const stops = computed(() => [
		{ endpoint: props.source, receiver: undefined },
		...props.receivers.map((receiver) => ({ endpoint: receiver, receiver })),
	]);
</script>

<template>
	<ol class="workspace-transfer-route" :aria-label="t('transferCenter.route')" role="list">
		<li
			v-for="{ endpoint, receiver } in stops"
			:key="(receiver ? 'to-' : 'from-') + endpoint.key"
			:data-target="!!receiver || undefined"
			:aria-label="t(receiver ? 'transferCenter.receiver' : 'transferCenter.sender')"
		>
			<div class="workspace-transfer-route-address">
				<span class="workspace-transfer-route-icon" aria-hidden="true">
					<component
						:is="(receiver ? receivingIcons : sendingIcons)[endpoint.local ? 'local' : 'server']"
						:size="14"
						:stroke-width="1.8"
					/>
				</span>
				<div class="workspace-transfer-route-address-text">
					<bdi
						class="workspace-transfer-route-host"
						:data-ui-tooltip="endpoint.method"
						:aria-description="endpoint.method"
						>{{ endpoint.name }}</bdi
					>
					<bdi v-if="endpoint.path" class="workspace-transfer-route-value" :title="endpoint.path">
						<span v-for="(segment, index) in endpoint.path.split(/(?<=[^/\\][/\\])/u)" :key="index">{{
							segment
						}}</span>
					</bdi>
				</div>
			</div>
			<div v-if="receiver && (receiver.state || receivers.length > 1)" class="workspace-transfer-route-status">
				<slot name="status" :receiver="receiver" />
			</div>
		</li>
	</ol>
</template>

<style scoped>
	.workspace-transfer-route {
		--route-surface: light-dark(color-mix(in srgb, var(--ui-primary) 4%, #f8f9fd), rgba(255, 255, 255, 0.035));
		--route-connector: color-mix(in srgb, var(--ui-primary) 34%, var(--ui-border));
		--route-edge: color-mix(in srgb, var(--ui-primary) 14%, var(--ui-border));
		--route-inset: 9px;
		--route-marker-size: 24px;
		--route-marker-radius: calc(var(--route-marker-size) / 2);
		--route-branch-size: 20px;
		--route-branch-top: calc(var(--route-inset) + var(--route-marker-radius));
		--route-inline-gap: 8px;
		margin: 0;
		padding: 6px 11px;
		border: 1px solid var(--route-edge);
		border-radius: 15px;
		background: var(--route-surface);
		list-style: none;
	}
	.workspace-transfer-route > li {
		position: relative;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		align-items: center;
		padding: var(--route-inset) 0;
	}
	.workspace-transfer-route > li:has(> .workspace-transfer-route-status) {
		grid-template-columns: minmax(0, 1fr) auto;
		column-gap: 8px;
	}
	.workspace-transfer-route > li::before {
		position: absolute;
		inset-block: 0;
		inset-inline-start: var(--route-marker-radius);
		inline-size: 1px;
		background: var(--route-connector);
		pointer-events: none;
		content: '';
	}
	.workspace-transfer-route > li:first-child::before {
		inset-block-start: var(--route-branch-top);
	}
	.workspace-transfer-route > li[data-target]:last-child::before {
		inset-block-end: auto;
		inline-size: var(--route-branch-size);
		block-size: calc(var(--route-branch-top) + 1px);
		border-block-end: 1px solid var(--route-connector);
		border-inline-start: 1px solid var(--route-connector);
		border-end-start-radius: 4px;
		background: transparent;
	}
	.workspace-transfer-route > li:only-child::before {
		content: none;
	}
	.workspace-transfer-route > li[data-target]:not(:last-child)::after {
		position: absolute;
		inset-block-start: var(--route-branch-top);
		inset-inline-start: var(--route-marker-radius);
		inline-size: var(--route-branch-size);
		block-size: 1px;
		background: var(--route-connector);
		pointer-events: none;
		content: '';
	}
	.workspace-transfer-route-icon {
		z-index: 1;
		display: grid;
		inline-size: var(--route-marker-size);
		block-size: var(--route-marker-size);
		place-items: center;
		border-radius: 8px;
		background: color-mix(in srgb, var(--ui-primary) 13%, light-dark(#ffffff, #242136));
		color: var(--ui-primary);
		box-shadow:
			inset 0 0 0 1px color-mix(in srgb, var(--ui-primary) 22%, transparent),
			0 0 0 2px var(--route-surface);
	}
	[data-target] .workspace-transfer-route-icon {
		background: color-mix(in srgb, var(--ui-text) 7%, light-dark(#ffffff, #242136));
		color: var(--ui-muted);
		box-shadow:
			inset 0 0 0 1px var(--route-edge),
			0 0 0 2px var(--route-surface);
	}
	.workspace-transfer-route-address {
		display: grid;
		min-inline-size: 0;
		grid-template-columns: var(--route-marker-size) minmax(0, 1fr);
		align-items: start;
		column-gap: var(--route-inline-gap);
	}
	[data-target] > .workspace-transfer-route-address {
		padding-inline-start: var(--route-branch-size);
	}
	.workspace-transfer-route-address-text {
		display: flex;
		min-inline-size: 0;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 2px 10px;
	}
	.workspace-transfer-route-host {
		min-inline-size: 0;
		max-inline-size: 100%;
		color: var(--ui-text);
		font-size: 13.5px;
		font-weight: 560;
		line-height: 20px;
		overflow-wrap: anywhere;
	}
	.workspace-transfer-route-status {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 6px;
		min-inline-size: 52px;
	}
	.workspace-transfer-route-value {
		min-inline-size: 0;
		max-inline-size: 100%;
		color: var(--ui-muted);
		font-size: 12px;
		line-height: 1.5;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		user-select: text;
	}
	.workspace-transfer-route-value > span {
		display: inline-block;
		max-inline-size: 100%;
		vertical-align: top;
	}
</style>
