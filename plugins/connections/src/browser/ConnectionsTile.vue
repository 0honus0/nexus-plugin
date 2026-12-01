<script setup lang="ts">
	import { computed, onMounted, watchEffect, type Ref } from 'vue';
	import { UiActionCard } from 'nexus-terminal/browser/ui';
	import type { PluginApplicationTileProps } from 'nexus-terminal/browser';
	import type { ConnectionsClient } from './connections-client-api.js';
	import { useI18n } from 'vue-i18n';
	import { messages } from './messages.js';
	import { ConnectionTypeSchema, type ConnectionType } from '../shared/connection-types';

	const props = defineProps<PluginApplicationTileProps & { runtime: ConnectionsClient; label: Ref<string> }>();
	const { t, n } = useI18n({ useScope: 'local', messages });
	watchEffect(() => (props.label.value = t('title')));
	const { catalog, loaded } = props.runtime;
	const saved = computed(() => catalog.value.connections.length);
	const savedCount = computed(() => formatCount(saved.value));

	function formatCount(count: number) {
		if (!loaded.value) return '—';
		return count < 1000 ? n(count) : n(count, { notation: 'compact', maximumFractionDigits: 0 });
	}

	const shape = computed(() =>
		props.size.columns === 1 && props.size.rows === 1
			? 'compact'
			: props.size.rows === 1
				? 'wide'
				: props.size.columns === 1
					? 'tall'
					: 'square',
	);

	const groups = computed(() => {
		const counts = new Map<ConnectionType, number>();
		for (const connection of catalog.value.connections)
			counts.set(connection.type, (counts.get(connection.type) ?? 0) + 1);
		return ConnectionTypeSchema.options.map((type) => ({ type, count: counts.get(type) ?? 0 }));
	});

	onMounted(() => {
		if (!loaded.value)
			void props.runtime
				.refresh(props.view.signal)
				.catch((cause) => props.runtime.report(cause, props.view.signal));
	});
</script>

<template>
	<UiActionCard
		class="connections-tile"
		:data-shape="shape"
		:label="t('title')"
		:title="t('title') + ' · ' + (loaded ? n(saved) : '—') + ' ' + t('tile.saved')"
		@click="open"
	>
		<span class="connections-tile__header">
			<span class="connections-tile__title">{{ t('title') }}</span>
			<span class="connections-tile__index-mark" aria-hidden="true" />
		</span>
		<span class="connections-tile__total">
			<strong :style="{ '--count-characters': savedCount.length }">{{ savedCount }}</strong>
			<span>{{ t('tile.saved') }}</span>
		</span>
		<span v-if="shape !== 'compact'" class="connections-tile__groups">
			<span v-for="group in groups" :key="group.type" class="connections-tile__group" :data-type="group.type">
				<span class="connections-tile__group-label">{{ t(`types.${group.type}`) }}</span>
				<strong
					:style="{ '--count-characters': formatCount(group.count).length }"
					:title="loaded ? n(group.count) : undefined"
					>{{ formatCount(group.count) }}</strong
				>
			</span>
		</span>
	</UiActionCard>
</template>

<style scoped>
	.connections-tile {
		--_ink: var(--ui-connections-tile-text, color-mix(in srgb, var(--ui-text) 92%, #8e673b));
		--_muted: var(--ui-connections-tile-muted, color-mix(in srgb, var(--ui-text) 74%, #a48359));
		--_accent: var(--ui-connections-tile-accent, color-mix(in srgb, var(--ui-text) 50%, #b4854b));
		--_paper: color-mix(in srgb, var(--ui-surface) 87%, #bb924f);
		--_rule: color-mix(in srgb, var(--_accent) 32%, transparent);
		--_cut: color-mix(in srgb, var(--_accent) 14%, transparent);
		--_mono: var(--ui-font-mono, 'IBM Plex Mono', ui-monospace, monospace);
		--_inset: clamp(8px, 7cqmin, 27px);
		--ui-action-card-background: var(
			--ui-connections-tile-background,
			linear-gradient(
				152deg,
				color-mix(in srgb, var(--ui-surface) 89%, #fff0c2),
				var(--_paper) 64%,
				color-mix(in srgb, var(--ui-surface) 80%, #ae8647)
			)
		);
		--ui-action-card-text: var(--_ink);
		box-shadow: inset 0 0 0 1px var(--_rule);
	}

	.connections-tile :deep(.ui-action-card__content) {
		position: relative;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		grid-template-rows: auto minmax(0, 1fr) minmax(0, 1.4fr);
		gap: clamp(5px, 5cqh, 18px);
		padding: var(--_inset);
	}

	.connections-tile__header {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		gap: 6px;
		min-width: 0;
		padding-block-end: clamp(4px, 2.4cqh, 9px);
		border-block-end: 3px double var(--_rule);
	}

	.connections-tile__title {
		min-width: 0;
		overflow: hidden;
		color: var(--_ink);
		font-family: 'Instrument Serif', Georgia, serif;
		font-size: clamp(12px, min(8cqi, 12cqh), 28px);
		font-weight: 600;
		line-height: 1.1;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.connections-tile__index-mark {
		position: relative;
		isolation: isolate;
		display: block;
		inline-size: clamp(13px, min(16cqi, 15cqh), 28px);
		aspect-ratio: 1.6;
		margin-inline-end: 2px;
		border: 1px solid var(--_accent);
		border-radius: 1px;
		color: var(--_accent);
		background:
			linear-gradient(currentColor, currentColor) 78% 36% / 40% 1px no-repeat,
			linear-gradient(currentColor, currentColor) 66% 67% / 27% 1px no-repeat,
			var(--_paper);
	}

	.connections-tile__index-mark::before,
	.connections-tile__index-mark::after {
		position: absolute;
		content: '';
	}

	.connections-tile__index-mark::before {
		z-index: -1;
		inset: -4px -3px 2px 3px;
		border: 1px solid currentColor;
		border-radius: 1px;
		opacity: 0.55;
	}

	.connections-tile__index-mark::after {
		inset-block-start: calc(50% - 1px);
		inset-inline-start: 18%;
		inline-size: 3px;
		block-size: 3px;
		background: currentColor;
	}

	.connections-tile__total {
		display: flex;
		align-items: baseline;
		align-self: center;
		gap: clamp(5px, 4cqi, 13px);
		min-width: 0;
		color: var(--_muted);
	}

	.connections-tile__total strong,
	.connections-tile__group > strong {
		font-family: var(--_mono);
		font-weight: 600;
		line-height: 1;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}

	.connections-tile__total strong {
		color: var(--_ink);
		font-size: clamp(16px, min(23cqh, calc(108cqi / max(2, var(--count-characters)))), 67px);
		letter-spacing: -0.065em;
	}

	.connections-tile__total > span {
		font-size: clamp(9px, 6cqmin, 12px);
		font-weight: 650;
		line-height: 1;
		letter-spacing: 0.045em;
		text-transform: uppercase;
		white-space: nowrap;
	}

	.connections-tile__groups {
		display: grid;
		grid-template-rows: repeat(3, minmax(0, 1fr));
		min-width: 0;
		min-height: 0;
		border: 1px solid var(--_rule);
		border-inline-start: 2px solid var(--_rule);
		background: color-mix(in srgb, var(--_paper) 68%, transparent);
		box-shadow:
			2px 2px 0 var(--_cut),
			4px 4px 0 var(--_cut);
	}

	.connections-tile__group {
		--_channel: var(--_accent);
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) auto;
		align-items: baseline;
		align-content: center;
		gap: clamp(4px, 4cqi, 12px);
		min-width: 0;
		padding-inline: clamp(4px, 4.2cqi, 15px);
	}

	.connections-tile__group + .connections-tile__group {
		border-block-start: 1px solid var(--_rule);
	}

	.connections-tile__group::after {
		grid-row: 1;
		grid-column: 2;
		align-self: center;
		border-block-start: 1px dotted var(--_rule);
		content: '';
	}

	.connections-tile__group[data-type='ssh'] {
		--_channel: color-mix(in srgb, var(--ui-text) 51%, #b07835);
	}

	.connections-tile__group[data-type='rdp'] {
		--_channel: color-mix(in srgb, var(--ui-text) 51%, #679357);
	}

	.connections-tile__group[data-type='vnc'] {
		--_channel: color-mix(in srgb, var(--ui-text) 51%, #5d8a9b);
	}

	.connections-tile__group-label {
		color: var(--_channel);
		font-family: var(--_mono);
		font-size: clamp(9px, min(7cqi, 8cqh), 13px);
		font-weight: 650;
		line-height: 1;
		letter-spacing: 0.065em;
		white-space: nowrap;
	}

	.connections-tile__group > strong {
		grid-column: 3;
		color: var(--_ink);
		font-size: clamp(9px, min(10cqh, calc(65cqi / max(2, var(--count-characters)))), 22px);
	}

	.connections-tile[data-shape='compact'] :deep(.ui-action-card__content) {
		grid-template-rows: auto minmax(0, 1fr);
		gap: 4px;
	}

	.connections-tile[data-shape='compact'] .connections-tile__total {
		gap: clamp(4px, 5cqi, 8px);
	}

	.connections-tile[data-shape='compact'] .connections-tile__total strong {
		font-size: clamp(13px, min(34cqh, calc(90cqi / max(2, var(--count-characters)))), 45px);
	}

	.connections-tile[data-shape='wide'] :deep(.ui-action-card__content) {
		grid-template-columns: minmax(0, 1fr) auto;
		grid-template-rows: minmax(0, 1fr) auto;
		gap: clamp(3px, 5cqh, 8px);
		padding: clamp(5px, 9cqh, 15px);
	}

	.connections-tile[data-shape='wide'] .connections-tile__header {
		grid-template-columns: minmax(0, 1fr);
		align-content: center;
		padding-block-end: 0;
		border: 0;
	}

	.connections-tile[data-shape='wide'] .connections-tile__index-mark {
		display: none;
	}

	.connections-tile[data-shape='wide'] .connections-tile__total {
		gap: clamp(4px, 5cqh, 8px);
	}

	.connections-tile[data-shape='wide'] .connections-tile__total strong {
		font-size: clamp(12px, 25cqh, 32px);
	}

	.connections-tile[data-shape='wide'] .connections-tile__groups {
		grid-column: 1 / -1;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		grid-template-rows: minmax(0, 1fr);
		block-size: clamp(20px, 32cqh, 38px);
		box-shadow: 2px 2px 0 var(--_cut);
	}

	.connections-tile[data-shape='wide'] .connections-tile__group {
		grid-template-rows: minmax(0, 1fr) auto;
		padding-inline: clamp(4px, 7cqh, 12px);
		padding-block-end: clamp(2px, 6cqh, 8px);
		column-gap: 4px;
		row-gap: 0;
	}

	.connections-tile[data-shape='wide'] .connections-tile__group + .connections-tile__group {
		border-block-start: 0;
		border-inline-start: 1px solid var(--_rule);
	}

	.connections-tile[data-shape='wide'] .connections-tile__group-label,
	.connections-tile[data-shape='wide'] .connections-tile__group::after {
		grid-row: 2;
	}

	.connections-tile[data-shape='wide'] .connections-tile__group > strong {
		grid-row: 2;
		font-size: clamp(9px, 15cqh, 17px);
	}

	.connections-tile[data-shape='tall'] :deep(.ui-action-card__content) {
		grid-template-rows: auto minmax(0, 0.7fr) minmax(0, 2fr);
		gap: clamp(4px, 6cqi, 13px);
	}

	.connections-tile[data-shape='tall'] .connections-tile__total {
		flex-wrap: wrap;
		gap: 3px 7px;
	}

	.connections-tile[data-shape='tall'] .connections-tile__total strong {
		font-size: clamp(15px, calc(92cqi / max(2, var(--count-characters))), 52px);
	}

	@container (max-width: 153px) {
		.connections-tile__header {
			grid-template-columns: minmax(0, 1fr);
		}

		.connections-tile__index-mark {
			display: none;
		}

		.connections-tile[data-shape='wide'] .connections-tile__total > span {
			display: none;
		}

		.connections-tile[data-shape='wide'] .connections-tile__group {
			grid-template-columns: minmax(0, 1fr);
			justify-items: center;
			padding-inline: 1px;
			row-gap: 1px;
		}

		.connections-tile[data-shape='wide'] .connections-tile__group > strong {
			grid-column: 1;
		}

		.connections-tile[data-shape='wide'] .connections-tile__group::after {
			display: none;
		}

		.connections-tile[data-shape='wide'] .connections-tile__group-label {
			grid-row: 1;
			align-self: end;
			font-size: 8px;
			letter-spacing: 0;
		}
	}

	@container (max-width: 102px) {
		.connections-tile {
			--_inset: clamp(4px, 7cqmin, 8px);
		}

		.connections-tile__title {
			font-size: clamp(10px, 13cqi, 14px);
		}

		.connections-tile[data-shape='compact'] .connections-tile__total {
			flex-wrap: wrap;
		}

		.connections-tile[data-shape='wide'] .connections-tile__title {
			font-size: 10px;
		}
	}

	@container (max-width: 66px) {
		.connections-tile[data-shape='compact'] :deep(.ui-action-card__content),
		.connections-tile[data-shape='tall'] :deep(.ui-action-card__content) {
			grid-template-rows: minmax(0, 1fr);
			gap: 3px;
		}

		.connections-tile[data-shape='tall'] :deep(.ui-action-card__content) {
			grid-template-rows: auto minmax(0, 1fr);
		}

		.connections-tile__header {
			display: none;
		}

		.connections-tile__total {
			flex-direction: column;
			align-items: center;
			justify-content: center;
			gap: 3px;
			padding-block: 2px;
		}

		.connections-tile__total > span {
			font-size: 8px;
			letter-spacing: 0;
		}

		.connections-tile[data-shape='compact'] .connections-tile__total strong,
		.connections-tile[data-shape='tall'] .connections-tile__total strong {
			font-size: clamp(10px, min(48cqh, calc(115cqi / max(2, var(--count-characters)))), 25px);
		}

		.connections-tile__groups {
			box-shadow: 1px 1px 0 var(--_cut);
		}

		.connections-tile__group {
			grid-template-columns: minmax(0, 1fr) auto;
			gap: 1px;
			padding-inline: 2px;
		}

		.connections-tile__group::after {
			display: none;
		}

		.connections-tile__group-label {
			font-size: 8px;
			letter-spacing: 0;
		}

		.connections-tile__group > strong {
			grid-column: 2;
			font-size: clamp(7px, calc(43cqi / max(2, var(--count-characters))), 12px);
		}
	}

	@container (max-width: 44px) {
		.connections-tile__group {
			grid-template-columns: minmax(0, 1fr);
			justify-items: center;
			padding-inline: 1px;
			gap: 0;
		}

		.connections-tile__group > strong {
			grid-column: 1;
		}
	}

	@container (max-height: 66px) {
		.connections-tile[data-shape='compact'] .connections-tile__header {
			padding-block-end: 2px;
		}

		.connections-tile[data-shape='wide'] :deep(.ui-action-card__content) {
			gap: 2px;
		}

		.connections-tile[data-shape='wide'] .connections-tile__total > span {
			display: none;
		}

		.connections-tile[data-shape='wide'] .connections-tile__group {
			padding-block-end: 1px;
		}
	}

	@container (max-height: 48px) {
		.connections-tile[data-shape='wide'] :deep(.ui-action-card__content) {
			padding-block: 3px;
		}

		.connections-tile[data-shape='wide'] .connections-tile__title,
		.connections-tile[data-shape='wide'] .connections-tile__total strong {
			font-size: 10px;
		}

		.connections-tile[data-shape='wide'] .connections-tile__group {
			padding-block-end: 0;
		}
	}
</style>
