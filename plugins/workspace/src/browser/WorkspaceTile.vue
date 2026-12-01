<script setup lang="ts">
	import { computed, onScopeDispose, shallowRef, watch } from 'vue';
	import { ArrowLeftRight, Pause, Terminal, Unplug } from '@lucide/vue';
	import { UiActionCard } from 'nexus-terminal/browser/ui';
	import type { PluginApplicationTileProps } from 'nexus-terminal/browser';
	import { useI18n } from 'vue-i18n';
	import { SessionListResponseSchema, WorkspaceSessionsTopic } from '../shared/workspace-types';
	import { WorkspaceI18n } from './workspace-i18n';
	import { summarizeWorkspaceSessions } from './workspace-tile-state';

	const props = defineProps<PluginApplicationTileProps>();
	const { locale } = useI18n({ useScope: 'global' });
	const i18n = new WorkspaceI18n(locale);
	onScopeDispose(i18n.dispose);

	const shape = computed(() =>
		props.size.columns === 1 && props.size.rows === 1
			? 'compact'
			: props.size.rows === 1
				? 'wide'
				: props.size.columns === 1
					? 'tall'
					: 'large',
	);
	const counts = shallowRef<ReturnType<typeof summarizeWorkspaceSessions>>();
	const metrics = [
		{ id: 'suspended', icon: Pause },
		{ id: 'disconnected', icon: Unplug },
		{ id: 'transfers', icon: ArrowLeftRight },
	] as const;
	const connected = computed(() => (counts.value ? i18n.n(counts.value.attached) : '—'));
	const summary = computed(() => {
		const value = counts.value;
		if (!value) return i18n.t('tile.unconfirmed');
		const total = value.attached + value.suspended + value.disconnected;
		if (total === 0) return i18n.t('tile.empty');
		return i18n.t(total === 1 ? 'tile.session' : 'tile.sessions', { count: i18n.n(total) });
	});

	watch(
		() => shape.value !== 'compact',
		(expanded, _, onCleanup) => {
			counts.value = undefined;
			if (!expanded || props.view.signal.aborted) return;
			const stop = props.context.app.state.subscribe(
				WorkspaceSessionsTopic,
				SessionListResponseSchema,
				{
					updated: ({ items }) => {
						counts.value = summarizeWorkspaceSessions(items);
					},

					unconfirmed: () => {
						counts.value = undefined;
					},
				},
				props.view.signal,
			);
			onCleanup(stop);
		},
		{ immediate: true },
	);
</script>

<template>
	<UiActionCard class="workspace-desktop-tile" :label="i18n.title.value" :title="i18n.title.value" @click="open">
		<span class="workspace-tile" :data-shape="shape">
			<span class="workspace-tile__heading">
				<strong aria-hidden="true">{{ i18n.title.value }}</strong>
				<span v-if="shape !== 'compact'" class="workspace-tile__summary">{{ summary }}</span>
			</span>

			<span class="workspace-tile__screen">
				<Terminal class="workspace-tile__glyph" :stroke-width="1.55" aria-hidden="true" />
				<span v-if="shape !== 'compact'" class="workspace-tile__connected">
					<span class="workspace-tile__connected-label">
						<span
							class="workspace-tile__dot"
							:data-live="!!counts?.attached || undefined"
							aria-hidden="true"
						/>
						<span>{{ i18n.t('tile.attached') }}</span>
					</span>
					<strong>{{ connected }}</strong>
				</span>
				<span v-if="shape === 'large' && counts?.latestConnectedName" class="workspace-tile__recent">
					<span>{{ i18n.t('tile.recent') }}</span>
					<strong :title="counts.latestConnectedName">{{ counts.latestConnectedName }}</strong>
				</span>
			</span>

			<span v-if="shape !== 'compact'" class="workspace-tile__metrics">
				<span
					v-for="metric in metrics"
					:key="metric.id"
					class="workspace-tile__metric"
					:data-metric="metric.id"
					:title="i18n.t('tile.' + metric.id)"
				>
					<component :is="metric.icon" class="workspace-tile__metric-icon" aria-hidden="true" />
					<span class="workspace-tile__metric-label">{{ i18n.t('tile.' + metric.id) }}</span>
					<strong>{{ counts ? i18n.n(counts[metric.id]) : '—' }}</strong>
				</span>
			</span>
		</span>
	</UiActionCard>
</template>

<style scoped>
	.workspace-desktop-tile {
		--_ink: color-mix(in srgb, var(--ui-text, #153039) 90%, #237e70);
		--_muted: color-mix(in srgb, var(--ui-muted, #466268) 88%, #347970);
		--_edge: color-mix(in srgb, var(--_ink) 19%, var(--ui-surface, #f7fbfa));
		--_screen-text: #e0fff5;
		--_screen-muted: #a7cfc8;
		--ui-action-card-text: var(--_ink);
		--ui-action-card-background: linear-gradient(
			146deg,
			color-mix(in srgb, #50a289 5%, var(--ui-surface, #f7fbfa)),
			color-mix(in srgb, #50a289 19%, var(--ui-surface, #f7fbfa))
		);
		container-type: size;
		box-shadow: inset 0 0 0 1px var(--_edge);
	}
	.workspace-desktop-tile:focus-visible::after {
		content: '';
		position: absolute;
		z-index: 1;
		inset: 3px;
		border: 2px solid var(--ui-success, #08705f);
		border-radius: inherit;
		pointer-events: none;
	}
	.workspace-tile {
		--_space: clamp(8px, 5.8cqmin, 20px);
		display: grid;
		grid-template: 'heading' auto 'screen' minmax(0, 1fr) 'metrics' auto / minmax(0, 1fr);
		gap: clamp(6px, 3.7cqmin, 14px);
		inline-size: 100%;
		block-size: 100%;
		padding: var(--_space);
	}
	.workspace-tile__heading {
		grid-area: heading;
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 6px;
		min-inline-size: 0;
		line-height: 1.2;
	}
	.workspace-tile__heading strong {
		min-inline-size: 0;
		overflow: hidden;
		font-size: clamp(13px, 7cqmin, 22px);
		letter-spacing: -0.025em;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-tile__summary {
		flex: none;
		color: var(--_muted);
		font-size: clamp(10px, 4cqmin, 13px);
	}
	.workspace-tile__screen {
		grid-area: screen;
		position: relative;
		isolation: isolate;
		display: grid;
		grid-template-columns: minmax(0, 3fr) minmax(0, 5fr);
		align-items: end;
		gap: 8px;
		min-inline-size: 0;
		min-block-size: 0;
		overflow: hidden;
		padding: clamp(9px, 5.7cqmin, 20px);
		border-radius: clamp(8px, 5cqmin, 16px);
		background:
			radial-gradient(ellipse at 100% 5%, #1e4948, transparent 72%), linear-gradient(125deg, #0a2429, #103437);
		color: var(--_screen-text);
		box-shadow:
			inset 0 0 0 1px #ffffff24,
			inset 0 -12px 22px #061b206b;
	}
	.workspace-tile__glyph {
		position: absolute;
		z-index: -1;
		inset-block-start: clamp(7px, 4.3cqmin, 17px);
		inset-inline-end: clamp(8px, 5cqmin, 18px);
		inline-size: clamp(19px, 16cqmin, 48px);
		block-size: auto;
		color: #87dbbd;
		opacity: 0.53;
	}
	.workspace-tile__connected,
	.workspace-tile__recent {
		display: grid;
		gap: 4px;
		min-inline-size: 0;
	}
	.workspace-tile__connected {
		justify-items: start;
	}
	.workspace-tile__connected-label {
		display: flex;
		align-items: center;
		gap: 6px;
		min-inline-size: 0;
		color: var(--_screen-muted);
		font-size: clamp(10px, 4.7cqmin, 14px);
		line-height: 1;
		white-space: nowrap;
	}
	.workspace-tile__dot {
		flex: none;
		inline-size: 6px;
		block-size: 6px;
		border-radius: 50%;
		background: #6a918c;
	}
	.workspace-tile__dot[data-live] {
		background: #81f3ca;
		box-shadow: 0 0 0 3px #81f3ca2e;
	}
	.workspace-tile__connected > strong,
	.workspace-tile__metric > strong {
		font-family: ui-monospace, monospace;
		font-variant-numeric: tabular-nums;
		line-height: 1;
	}
	.workspace-tile__connected > strong {
		font-size: clamp(23px, min(23cqh, 22cqi), 64px);
		letter-spacing: -0.08em;
	}
	.workspace-tile__recent {
		padding-inline-start: clamp(7px, 4cqi, 12px);
		border-inline-start: 1px solid #78aaa36e;
		color: var(--_screen-muted);
		font-size: clamp(10px, 4cqi, 12px);
		line-height: 1.15;
	}
	.workspace-tile__recent > strong {
		overflow: hidden;
		color: var(--_screen-text);
		font-size: clamp(11px, 4.2cqi, 14px);
		font-weight: 560;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-tile__metrics {
		grid-area: metrics;
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		min-inline-size: 0;
	}
	.workspace-tile__metric {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		align-items: center;
		align-content: center;
		gap: 5px;
		min-inline-size: 0;
		padding-inline: clamp(5px, 2.4cqi, 10px);
		font-size: clamp(10px, 4.3cqmin, 12px);
		line-height: 1.15;
	}
	.workspace-tile__metric:first-child {
		padding-inline-start: 0;
	}
	.workspace-tile__metric:last-child {
		padding-inline-end: 0;
	}
	.workspace-tile__metric + .workspace-tile__metric {
		border-inline-start: 1px solid var(--_edge);
	}
	.workspace-tile__metric-icon {
		inline-size: clamp(11px, 5.7cqmin, 15px);
		block-size: auto;
		color: var(--ui-success, #2e6c67);
	}
	.workspace-tile__metric-label {
		grid-column: 1 / -1;
		grid-row: 2;
		overflow: hidden;
		color: var(--_muted);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-tile__metric > strong {
		grid-column: 2;
		grid-row: 1;
		font-size: clamp(14px, 7cqmin, 25px);
	}

	.workspace-tile[data-shape='compact'] {
		grid-template: 'screen' minmax(0, 1fr) 'heading' auto / minmax(0, 1fr);
		gap: 0;
		padding: 0;
	}
	.workspace-tile[data-shape='compact'] .workspace-tile__heading {
		padding: clamp(4px, 8cqmin, 8px) clamp(5px, 10cqi, 12px);
	}
	.workspace-tile[data-shape='compact'] .workspace-tile__heading strong {
		font-size: clamp(9px, 13cqi, 13px);
	}
	.workspace-tile[data-shape='compact'] .workspace-tile__screen {
		border-end-start-radius: 0;
		border-end-end-radius: 0;
	}
	.workspace-tile[data-shape='compact'] .workspace-tile__glyph {
		inset-inline: clamp(8px, 12cqi, 16px) auto;
		inset-block: auto clamp(5px, 8cqh, 12px);
		inline-size: clamp(24px, 43cqmin, 44px);
		opacity: 1;
	}

	.workspace-tile[data-shape='wide'] {
		--_space: clamp(5px, 7cqh, 10px);
		grid-template: 'heading screen' 1fr 'metrics screen' 1fr / minmax(0, 2fr) minmax(0, 1fr);
		gap: 2px clamp(4px, 5cqh, 12px);
	}
	.workspace-tile[data-shape='wide'] .workspace-tile__heading {
		align-self: end;
		padding-inline-start: min(1cqi, 5px);
	}
	.workspace-tile[data-shape='wide'] .workspace-tile__heading strong {
		font-size: clamp(11px, 6.1cqi, 17px);
	}
	.workspace-tile[data-shape='wide'] .workspace-tile__summary {
		white-space: nowrap;
	}
	.workspace-tile[data-shape='wide'] .workspace-tile__screen {
		grid-template-columns: minmax(0, 1fr);
		align-items: center;
		padding: clamp(5px, 10cqh, 12px);
	}
	.workspace-tile[data-shape='wide'] .workspace-tile__glyph {
		inset-block: 50% auto;
		translate: 0 -50%;
	}
	.workspace-tile[data-shape='wide'] .workspace-tile__connected {
		width: max-content;
		max-width: 100%;
	}
	.workspace-tile[data-shape='wide'] .workspace-tile__connected > strong {
		font-size: clamp(16px, 42cqh, 34px);
	}
	.workspace-tile[data-shape='wide'] .workspace-tile__metrics {
		align-self: center;
		justify-self: start;
		grid-template-columns: repeat(3, auto);
	}
	.workspace-tile[data-shape='wide'] .workspace-tile__metric {
		grid-template-columns: auto auto;
		gap: clamp(3px, 1.1cqi, 6px);
		padding-inline: clamp(3px, 1.2cqi, 5px);
		font-size: 10px;
	}
	.workspace-tile[data-shape='wide'] .workspace-tile__metric:first-child {
		padding-inline-start: min(1cqi, 5px);
	}
	.workspace-tile[data-shape='wide'] .workspace-tile__metric > strong {
		font-size: clamp(11px, 22cqh, 18px);
	}

	.workspace-tile[data-shape='tall'] {
		--_space: clamp(4px, 9cqi, 12px);
		gap: clamp(5px, 7cqi, 11px);
	}
	.workspace-tile[data-shape='tall'] .workspace-tile__heading {
		flex-direction: column;
		gap: 3px;
	}
	.workspace-tile[data-shape='tall'] .workspace-tile__heading strong {
		max-inline-size: 100%;
		font-size: clamp(10px, 14cqi, 15px);
	}
	.workspace-tile[data-shape='tall'] .workspace-tile__screen {
		grid-template-columns: minmax(0, 1fr);
		padding: clamp(5px, 10cqi, 12px);
	}
	.workspace-tile[data-shape='tall'] .workspace-tile__glyph {
		inset-inline: clamp(5px, 9cqi, 12px) auto;
	}
	.workspace-tile[data-shape='tall'] .workspace-tile__connected {
		gap: 5px;
	}
	.workspace-tile[data-shape='tall'] .workspace-tile__connected > strong {
		font-size: clamp(18px, 39cqi, 40px);
	}
	.workspace-tile[data-shape='tall'] .workspace-tile__metrics {
		grid-template-columns: minmax(0, 1fr);
	}
	.workspace-tile[data-shape='tall'] .workspace-tile__metric {
		grid-template-columns: auto minmax(0, 1fr) auto;
		gap: 4px;
		padding-inline: 0;
		padding-block: clamp(3px, 6cqi, 8px);
	}
	.workspace-tile[data-shape='tall'] .workspace-tile__metric + .workspace-tile__metric {
		border-inline-start: 0;
		border-block-start: 1px solid var(--_edge);
	}
	.workspace-tile[data-shape='tall'] .workspace-tile__metric-label {
		grid-column: 2;
		grid-row: 1;
	}
	.workspace-tile[data-shape='tall'] .workspace-tile__metric > strong {
		grid-column: 3;
		font-size: clamp(11px, 15cqi, 16px);
	}

	@container (max-width: 258px) {
		.workspace-tile[data-shape='wide'] .workspace-tile__summary,
		.workspace-tile[data-shape='wide'] .workspace-tile__metric-label {
			position: absolute;
			inline-size: 1px;
			block-size: 1px;
			overflow: hidden;
			clip-path: inset(50%);
		}
	}
	@container (max-width: 185px) {
		.workspace-tile[data-shape='wide'] .workspace-tile__connected {
			display: flex;
			align-items: center;
			gap: 5px;
		}
		.workspace-tile[data-shape='large'] .workspace-tile__metric {
			padding-inline: 4px;
			column-gap: 3px;
		}
		.workspace-tile[data-shape='large'] .workspace-tile__metric:first-child {
			padding-inline-start: 0;
		}
		.workspace-tile[data-shape='large'] .workspace-tile__metric-label,
		.workspace-tile[data-shape='wide'] .workspace-tile__glyph,
		.workspace-tile[data-shape='wide'] .workspace-tile__connected-label > span:last-child {
			position: absolute;
			inline-size: 1px;
			block-size: 1px;
			overflow: hidden;
			clip-path: inset(50%);
		}
	}
	@container (min-width: 84px) and (max-width: 114px) {
		.workspace-tile[data-shape='tall'] .workspace-tile__metric {
			grid-template-columns: minmax(0, 1fr) auto;
		}
		.workspace-tile[data-shape='tall'] .workspace-tile__metric-icon {
			display: none;
		}
		.workspace-tile[data-shape='tall'] .workspace-tile__metric-label {
			grid-column: 1;
		}
		.workspace-tile[data-shape='tall'] .workspace-tile__metric > strong {
			grid-column: 2;
		}
	}
	@container (max-width: 115px) {
		.workspace-tile[data-shape='wide'] {
			grid-template-columns: minmax(0, 1fr) clamp(19px, 29cqi, 31px);
		}
		.workspace-tile[data-shape='wide'] .workspace-tile__heading strong {
			font-size: 10px;
		}
		.workspace-tile[data-shape='wide'] .workspace-tile__metric {
			padding-inline: 1px;
			gap: 1px;
		}
		.workspace-tile[data-shape='wide'] .workspace-tile__metric-icon {
			inline-size: 8px;
		}
		.workspace-tile[data-shape='wide'] .workspace-tile__metric > strong {
			font-size: 9px;
		}
		.workspace-tile[data-shape='wide'] .workspace-tile__screen {
			padding-inline: 3px;
		}
		.workspace-tile[data-shape='wide'] .workspace-tile__connected {
			gap: 2px;
		}
		.workspace-tile[data-shape='wide'] .workspace-tile__connected-label {
			font-size: 9px;
			gap: 3px;
		}
		.workspace-tile[data-shape='wide'] .workspace-tile__dot {
			inline-size: 4px;
			block-size: 4px;
		}
		.workspace-tile[data-shape='large'] .workspace-tile__summary {
			position: absolute;
			inline-size: 1px;
			block-size: 1px;
			overflow: hidden;
			clip-path: inset(50%);
		}
	}
	@container (max-width: 83px) {
		.workspace-tile[data-shape='tall'] .workspace-tile__metric {
			grid-template-columns: auto auto;
			justify-content: space-between;
		}
		.workspace-tile[data-shape='tall'] .workspace-tile__metric > strong {
			grid-column: 2;
		}
		.workspace-tile[data-shape='tall'] .workspace-tile__metric-label {
			position: absolute;
			inline-size: 1px;
			block-size: 1px;
			overflow: hidden;
			clip-path: inset(50%);
		}
	}
	@container (max-width: 61px) {
		.workspace-tile[data-shape='compact'] {
			grid-template: 'screen' minmax(0, 1fr) / minmax(0, 1fr);
			padding: 3px;
		}
		.workspace-tile[data-shape='compact'] .workspace-tile__heading,
		.workspace-tile[data-shape='tall'] .workspace-tile__heading,
		.workspace-tile[data-shape='tall'] .workspace-tile__connected-label > span:last-child {
			position: absolute;
			inline-size: 1px;
			block-size: 1px;
			overflow: hidden;
			clip-path: inset(50%);
		}
		.workspace-tile[data-shape='compact'] .workspace-tile__screen {
			border-radius: clamp(6px, 19cqmin, 10px);
		}
		.workspace-tile[data-shape='compact'] .workspace-tile__glyph {
			inset: 50% auto auto 50%;
			translate: -50% -50%;
		}
		.workspace-tile[data-shape='tall'] {
			grid-template-rows: 0 minmax(0, 1fr) auto;
			gap: 4px;
		}
		.workspace-tile[data-shape='tall'] .workspace-tile__connected > strong {
			font-size: clamp(14px, 39cqi, 23px);
		}
	}
	@container (max-height: 69px) {
		.workspace-tile[data-shape='wide'] .workspace-tile__metric-label {
			position: absolute;
			inline-size: 1px;
			block-size: 1px;
			overflow: hidden;
			clip-path: inset(50%);
		}
		.workspace-tile[data-shape='wide'] .workspace-tile__summary {
			font-size: 9px;
		}
	}
</style>
