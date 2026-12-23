<script setup lang="ts">
	import { computed, onScopeDispose, shallowRef } from 'vue';
	import { Pause, Terminal, Unplug } from '@lucide/vue';
	import { UiActionCard } from 'nexus-terminal/browser/ui';
	import type { PluginApplicationTileProps } from 'nexus-terminal/browser';

	import { SessionListResponseSchema, WorkspaceSessionsTopic } from '../shared/workspace-types';
	import { useWorkspaceI18n } from './workspace-i18n';
	import { summarizeWorkspaceSessions } from './workspace-tile-state';

	const props = defineProps<PluginApplicationTileProps>();

	const i18n = useWorkspaceI18n();

	const single = computed(() => props.size.columns === 1 && props.size.rows === 1);
	const shape = computed(() => {
		const { columns, rows } = props.size;
		if (columns === 1 && rows === 1) return 'single';
		if (rows === 1) return columns === 2 ? 'pair' : 'wide';
		if (columns === 1) return 'tall';
		return 'large';
	});

	const counts = shallowRef<ReturnType<typeof summarizeWorkspaceSessions>>();
	const pairMetrics = ['attached', 'suspended', 'disconnected'] as const;
	const metrics = [
		{ id: 'suspended', icon: Pause },
		{ id: 'disconnected', icon: Unplug },
	] as const;

	const connected = computed(() => (counts.value ? i18n.n(counts.value.attached) : '—'));
	const hasLive = computed(() => (counts.value?.attached ?? 0) > 0);
	const summary = computed(() => {
		const value = counts.value;
		if (!value) return i18n.t('tile.unconfirmed');
		const total = value.attached + value.suspended + value.disconnected;
		if (total === 0) return i18n.t('tile.empty');
		return i18n.t(total === 1 ? 'tile.session' : 'tile.sessions', { count: i18n.n(total) });
	});

	if (!props.view.signal.aborted) {
		onScopeDispose(
			props.context.app.state.subscribe(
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
			),
		);
	}
</script>

<template>
	<UiActionCard
		class="workspace-desktop-tile"
		:data-shape="shape"
		:data-single="single || undefined"
		:label="i18n.t('title')"
		@click="open"
	>
		<!-- 1x1 绿色终端图标 -->
		<span v-if="single" class="ws-single">
			<span class="ws-single__icon" aria-hidden="true">
				<Terminal :stroke-width="1.85" />
				<span v-if="hasLive" class="ws-single__live" />
			</span>
			<span class="ws-single__title">{{ i18n.t('title') }}</span>
		</span>

		<!-- 多尺寸会话概览 -->
		<span v-else class="ws-card" :data-shape="shape">
			<span v-if="shape !== 'pair'" class="ws-card__watermark" aria-hidden="true">
				<Terminal :stroke-width="1.1" />
			</span>

			<!-- 顶行：左侧图标标题；宽卡右上直接锚定在线数，大卡右上显示总会话 -->
			<span class="ws-card__head">
				<span class="ws-card__brand">
					<span class="ws-card__icon" aria-hidden="true"><Terminal :stroke-width="1.85" /></span>
					<strong class="ws-card__title">{{ i18n.t('title') }}</strong>
				</span>

				<span v-if="shape === 'wide'" class="ws-card__wide-live">
					<strong class="ws-card__wide-value">{{ connected }}</strong>
					<span class="ws-card__connected-label">
						<span class="ws-card__dot" :data-live="hasLive || undefined" aria-hidden="true" />
						<span>{{ i18n.t('tile.attached') }}</span>
					</span>
				</span>
				<span v-else-if="shape === 'large' || shape === 'pair'" class="ws-card__total-note">{{ summary }}</span>
			</span>

			<!-- 中段主指标（大卡 & 竖卡） -->
			<span v-if="shape === 'tall' || shape === 'large'" class="ws-card__hero" :data-live="hasLive || undefined">
				<span class="ws-card__connected">
					<strong class="ws-card__connected-value">{{ connected }}</strong>
					<span class="ws-card__connected-label">
						<span class="ws-card__dot" :data-live="hasLive || undefined" aria-hidden="true" />
						<span>{{ i18n.t('tile.attached') }}</span>
					</span>
				</span>
				<span v-if="shape === 'large' && counts?.latestConnectedName" class="ws-card__recent">
					<span>{{ i18n.t('tile.recent') }}</span>
					<strong :title="counts.latestConnectedName">{{ counts.latestConnectedName }}</strong>
				</span>
			</span>

			<!-- 底部细线分隔状态行 -->
			<span v-if="shape === 'pair'" class="ws-card__numbers">
				<span v-for="id in pairMetrics" :key="id" :title="i18n.t('tile.' + id)">
					<strong>{{ counts ? i18n.n(counts[id]) : '—' }}</strong>
					<span>{{ i18n.t('tile.compact.' + id) }}</span>
				</span>
			</span>
			<span v-else class="ws-card__footer">
				<span
					v-for="metric in metrics"
					:key="metric.id"
					class="ws-card__stat"
					:data-metric="metric.id"
					:title="i18n.t('tile.' + metric.id)"
				>
					<span class="ws-card__stat-meta">
						<component :is="metric.icon" class="ws-card__stat-icon" aria-hidden="true" />
						<span class="ws-card__stat-label">{{ i18n.t('tile.' + metric.id) }}</span>
					</span>
					<strong class="ws-card__stat-value">{{ counts ? i18n.n(counts[metric.id]) : '—' }}</strong>
				</span>
				<span
					v-if="shape === 'wide'"
					class="ws-card__wide-note"
					:title="counts?.latestConnectedName || summary"
				>
					{{ counts?.latestConnectedName || summary }}
				</span>
			</span>
		</span>
	</UiActionCard>
</template>

<style scoped>
	.workspace-desktop-tile {
		--_icon-top: light-dark(#32bc91, #38bf93);
		--_icon-bottom: light-dark(#078460, #087555);
		--_accent: light-dark(#087657, #75dfb9);
		--_ink: light-dark(#113f33, #e3faf1);
		--_muted: light-dark(#39695b, #a1cdbd);
		--_art: light-dark(#58aa91, #72c8ac);
		--_edge: light-dark(rgba(97, 185, 150, 0.38), rgba(121, 203, 172, 0.24));
		--_hairline: light-dark(rgba(24, 83, 62, 0.1), rgba(218, 249, 231, 0.12));
		--_live: light-dark(#06895f, #63e6b0);
		--ui-action-card-background: linear-gradient(
			150deg,
			light-dark(#edfbf5, #142e29),
			light-dark(#d2f1e4, #1b4538)
		);
		--ui-action-card-text: var(--_ink);
		position: relative;
		container-type: size;
		box-shadow:
			inset 0 1px 0 var(--ui-tile-rim, rgba(255, 255, 255, 0.88)),
			inset 0 0 0 1px var(--_edge);
	}

	.workspace-desktop-tile:not([data-single])::before {
		content: '';
		position: absolute;
		inset: 0;
		z-index: 0;
		border-radius: inherit;
		background: var(--ui-tile-bloom, none);
		pointer-events: none;
	}

	/* 适配 4 套桌面风格 */
	:where([data-ui-desktop-style='glass']) .workspace-desktop-tile:not([data-single]) {
		--ui-action-card-background: linear-gradient(
			150deg,
			light-dark(rgba(232, 255, 242, 0.62), rgba(30, 76, 61, 0.52)),
			light-dark(rgba(186, 237, 215, 0.4), rgba(12, 57, 44, 0.42))
		);
		--_edge: light-dark(rgba(255, 255, 255, 0.92), rgba(145, 227, 198, 0.3));
		--_hairline: light-dark(rgba(24, 83, 62, 0.11), rgba(218, 249, 231, 0.15));
		backdrop-filter: blur(14px) saturate(155%);
		-webkit-backdrop-filter: blur(14px) saturate(155%);
	}

	:where([data-ui-desktop-style='ceramic']) .workspace-desktop-tile:not([data-single]) {
		--ui-action-card-background: linear-gradient(
			160deg,
			light-dark(#ffffff, #172721),
			light-dark(#eef9f4, #20372e)
		);
		--_ink: light-dark(#173b30, #ecf8f3);
		--_muted: light-dark(#44665a, #adcebf);
		--_edge: light-dark(rgba(154, 198, 175, 0.54), rgba(134, 176, 158, 0.24));
		--_hairline: light-dark(rgba(30, 35, 50, 0.085), rgba(238, 241, 249, 0.1));
	}

	:where([data-ui-desktop-style='cream']) .workspace-desktop-tile:not([data-single]) {
		--ui-action-card-background: linear-gradient(
			150deg,
			light-dark(#f4f8ec, #202e25),
			light-dark(#e1efda, #283d2e)
		);
		--_ink: light-dark(#243e2c, #e2f5e9);
		--_muted: light-dark(#526951, #b3ceb9);
		--_edge: light-dark(rgba(147, 183, 142, 0.44), rgba(147, 188, 161, 0.24));
		--_hairline: light-dark(rgba(45, 45, 54, 0.095), rgba(240, 239, 244, 0.11));
	}

	/* ==========================================================
	 * 1x1 桌面图标
	 * ========================================================== */
	.workspace-desktop-tile[data-single] {
		--ui-action-card-background: transparent;
		--ui-action-card-text: var(--ui-text);
		box-shadow: none;
		overflow: visible;
	}

	.ws-single {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: clamp(5px, 6.5cqb, 7px);
		inline-size: 100%;
		block-size: 100%;
		padding: 2px 2px 0;
		box-sizing: border-box;
		text-align: center;
	}

	.ws-single__icon {
		position: relative;
		display: grid;
		place-items: center;
		block-size: clamp(44px, min(72cqi, 66cqb), 60px);
		aspect-ratio: 1;
		border-radius: 26%;
		background:
			radial-gradient(ellipse 85% 60% at 24% 8%, rgba(255, 255, 255, 0.28), transparent 62%),
			linear-gradient(152deg, var(--_icon-top), var(--_icon-bottom));
		color: #f6fffb;
		box-shadow:
			inset 0 1.5px 1px rgba(255, 255, 255, 0.34),
			inset 0 -1.5px 2px rgba(0, 0, 0, 0.26),
			0 10px 22px -6px light-dark(rgba(5, 110, 78, 0.38), rgba(0, 0, 0, 0.56)),
			0 2px 6px -1px light-dark(rgba(5, 110, 78, 0.2), rgba(0, 0, 0, 0.32));
		transition: transform var(--ui-motion-duration, 140ms) cubic-bezier(0.22, 1, 0.36, 1);
	}

	.ws-single__icon > svg {
		inline-size: 52%;
		block-size: 52%;
	}

	.ws-single__live {
		position: absolute;
		inset-block-start: -2px;
		inset-inline-end: -2px;
		inline-size: 11px;
		block-size: 11px;
		border-radius: 50%;
		background: var(--_live);
		box-shadow:
			0 0 0 2.5px light-dark(#ffffff, #19392c),
			0 0 8px color-mix(in srgb, var(--_live) 60%, transparent);
	}

	@media (hover: hover) {
		.workspace-desktop-tile[data-single]:hover .ws-single__icon {
			transform: translate3d(0, -2px, 0) scale3d(1.04, 1.04, 1);
		}
	}

	.workspace-desktop-tile[data-single]:active .ws-single__icon {
		transform: scale3d(0.95, 0.95, 1);
	}

	.ws-single__title {
		flex: none;
		max-inline-size: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--ui-text);
		font-size: clamp(11px, 13cqi, 12.5px);
		font-weight: 530;
		line-height: 1.3;
	}

	/* ==========================================================
	 * 多尺寸会话卡片
	 * ========================================================== */
	.ws-card {
		--_pad: clamp(11px, 7.6cqmin, 19px);
		position: relative;
		isolation: isolate;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
		gap: clamp(6px, 4.4cqb, 14px);
		inline-size: 100%;
		block-size: 100%;
		padding: var(--_pad);
		box-sizing: border-box;
		overflow: hidden;
	}

	.ws-card__watermark {
		position: absolute;
		z-index: 0;
		inset-block-start: 46%;
		inset-inline-end: max(-6px, calc(var(--_pad) * 0.2));
		display: grid;
		place-items: center;
		inline-size: min(44cqi, 50cqb, 130px);
		aspect-ratio: 1;
		color: var(--_art);
		opacity: 0.1;
		pointer-events: none;
		transform: translateY(-50%) rotate(-10deg);
	}

	.ws-card__watermark > svg {
		inline-size: 88%;
		block-size: 88%;
	}

	.ws-card__head {
		position: relative;
		z-index: 1;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: clamp(6px, 4cqmin, 10px);
		min-inline-size: 0;
	}

	.ws-card__brand {
		display: flex;
		align-items: center;
		gap: clamp(7px, 4.8cqmin, 11px);
		min-inline-size: 0;
	}

	.ws-card__icon {
		display: grid;
		flex: none;
		place-items: center;
		inline-size: clamp(24px, 20cqmin, 36px);
		aspect-ratio: 1;
		border-radius: clamp(8px, 7cqmin, 11px);
		background:
			radial-gradient(ellipse 85% 65% at 24% 8%, rgba(255, 255, 255, 0.28), transparent 64%),
			linear-gradient(150deg, var(--_icon-top), var(--_icon-bottom));
		color: #f6fffb;
		box-shadow:
			inset 0 1px 0 rgba(255, 255, 255, 0.34),
			0 6px 14px -6px light-dark(rgba(5, 110, 78, 0.42), rgba(0, 0, 0, 0.56));
	}

	.ws-card__icon > svg {
		inline-size: 56%;
		block-size: 56%;
	}

	.ws-card__title {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: clamp(12px, 7.5cqi, 15.5px);
		font-weight: 650;
		letter-spacing: -0.015em;
		line-height: 1.25;
	}

	.ws-card__total-note {
		flex: none;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--_muted);
		font-size: clamp(10px, 4.8cqmin, 12px);
		font-weight: 540;
		line-height: 1.2;
	}

	.ws-card__hero {
		position: relative;
		z-index: 1;
		display: flex;
		align-items: flex-end;
		justify-content: space-between;
		gap: clamp(8px, 4cqi, 14px);
		min-inline-size: 0;
		padding-block: clamp(2px, 1.5cqb, 6px);
	}

	.ws-card__connected {
		display: flex;
		align-items: baseline;
		gap: clamp(7px, 3.6cqmin, 11px);
		min-inline-size: 0;
	}

	.ws-card__connected-value {
		font-family: var(--ui-font-numeral, ui-monospace, monospace);
		font-size: clamp(28px, min(28cqmin, 24cqi), 48px);
		font-weight: 800;
		line-height: 0.92;
		letter-spacing: -0.04em;
		font-variant-numeric: tabular-nums;
		color: var(--_ink);
	}

	.ws-card__connected-label {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		color: var(--_muted);
		font-size: clamp(10.5px, 5cqmin, 12.5px);
		font-weight: 600;
		line-height: 1.1;
		white-space: nowrap;
	}

	.ws-card__dot {
		flex: none;
		inline-size: 7px;
		block-size: 7px;
		border-radius: 50%;
		background: color-mix(in srgb, var(--_muted) 56%, transparent);
	}

	.ws-card__dot[data-live] {
		background: var(--_live);
		box-shadow: 0 0 0 3px color-mix(in srgb, var(--_live) 22%, transparent);
	}

	.ws-card__recent {
		display: grid;
		gap: 2px;
		min-inline-size: 0;
		max-inline-size: 56%;
		padding-inline-start: clamp(8px, 4cqi, 12px);
		border-inline-start: 1px solid var(--_hairline);
		text-align: end;
	}

	.ws-card__recent > span {
		color: var(--_muted);
		font-size: clamp(9.5px, 4.3cqmin, 11px);
		line-height: 1.1;
	}

	.ws-card__recent > strong {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: clamp(11px, 5cqmin, 13.5px);
		font-weight: 640;
		color: var(--_ink);
	}

	.ws-card__footer {
		position: relative;
		z-index: 1;
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		min-inline-size: 0;
		padding-block-start: clamp(7px, 4.5cqb, 12px);
		border-block-start: 1px solid var(--_hairline);
	}

	.ws-card__stat {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 6px;
		min-inline-size: 0;
		padding-inline: clamp(2px, 2cqmin, 6px);
	}

	.ws-card__stat:first-child {
		padding-inline-start: 0;
		padding-inline-end: clamp(8px, 4.5cqmin, 14px);
	}

	.ws-card__stat + .ws-card__stat {
		padding-inline-start: clamp(8px, 4.5cqmin, 14px);
		padding-inline-end: 0;
		border-inline-start: 1px solid var(--_hairline);
	}

	.ws-card__stat-meta {
		display: inline-flex;
		align-items: center;
		gap: clamp(4px, 2.5cqmin, 6px);
		min-inline-size: 0;
	}

	.ws-card__stat-icon {
		flex: none;
		inline-size: clamp(12px, 5.5cqmin, 14px);
		block-size: auto;
		color: var(--_accent);
		opacity: 0.88;
	}

	.ws-card__stat-label {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--_muted);
		font-size: clamp(10px, 4.8cqmin, 12px);
		font-weight: 560;
	}

	.ws-card__stat-value {
		flex: none;
		font-family: var(--ui-font-numeral, ui-monospace, monospace);
		font-size: clamp(13.5px, 8cqmin, 18px);
		font-weight: 800;
		font-variant-numeric: tabular-nums;
		color: var(--_ink);
		line-height: 1;
	}

	/* 2 × 1：保留图标，三项计数共用基线。 */
	.ws-card[data-shape='pair'] {
		--_pad: clamp(5px, 10cqb, 13px) clamp(8px, 5.5cqi, 16px);
		gap: 3px;
	}

	.ws-card[data-shape='pair'] .ws-card__icon {
		inline-size: clamp(17px, 26cqb, 29px);
		border-radius: 30%;
	}

	.ws-card[data-shape='pair'] .ws-card__title {
		font-size: clamp(12px, 6.4cqi, 15px);
	}

	.ws-card[data-shape='pair'] .ws-card__total-note {
		color: var(--_muted);
		font-size: clamp(10px, 5cqi, 12px);
		font-weight: 500;
		white-space: nowrap;
	}

	.ws-card__numbers {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		margin-inline: -2cqi;
		text-align: center;
	}

	.ws-card__numbers > span {
		display: grid;
		gap: clamp(1px, 3cqb, 4px);
		line-height: 1.1;
		color: var(--_muted);
		font-size: clamp(10px, 5.3cqi, 12px);
		font-weight: 550;
	}

	.ws-card__numbers > span + span {
		border-inline-start: 1px solid var(--_hairline);
	}

	.ws-card__numbers strong {
		color: var(--_ink);
		font-size: clamp(13px, min(21cqb, 9cqi), 24px);
		line-height: 1;
		font-weight: 700;
		font-variant-numeric: tabular-nums;
	}

	@container (max-width: 260px) {
		.ws-card[data-shape='pair']:lang(en) .ws-card__total-note {
			display: none;
		}
	}

	@container (max-width: 176px) {
		.ws-card[data-shape='pair'] .ws-card__total-note {
			display: none;
		}
	}

	@container (max-height: 64px) {
		.ws-card[data-shape='pair'] {
			--_pad: 3px 8px;
		}
		.ws-card__numbers > span {
			gap: 1px;
		}
		.ws-card__numbers strong {
			font-size: 13px;
		}
	}

	/* ==========================================================
	 * 宽扁卡片（3x1 及更宽）：上下两层与本体卡片节奏统一
	 * ========================================================== */
	.ws-card[data-shape='wide'] {
		--_pad: clamp(9px, 11cqb, 13px) clamp(12px, 5.5cqi, 16px);
		gap: clamp(6px, 8cqb, 10px);
	}

	.ws-card[data-shape='wide'] .ws-card__watermark {
		inset-block-start: 52%;
		inline-size: min(26cqi, 72cqb, 74px);
		opacity: 0.08;
	}

	.ws-card[data-shape='wide'] .ws-card__icon {
		inline-size: clamp(24px, 32cqb, 30px);
		border-radius: clamp(8px, 10cqb, 10px);
	}

	.ws-card[data-shape='wide'] .ws-card__title {
		font-size: clamp(12px, 6.2cqi, 15px);
	}

	.ws-card__wide-live {
		flex: none;
		display: inline-flex;
		align-items: baseline;
		gap: 6px;
	}

	.ws-card__wide-value {
		font-family: var(--ui-font-numeral, ui-monospace, monospace);
		font-size: clamp(19px, 24cqb, 26px);
		font-weight: 800;
		line-height: 0.92;
		letter-spacing: -0.04em;
		font-variant-numeric: tabular-nums;
		color: var(--_ink);
	}

	.ws-card[data-shape='wide'] .ws-card__connected-label {
		font-size: clamp(10px, 12cqb, 11.5px);
	}

	.ws-card[data-shape='wide'] .ws-card__footer {
		display: flex;
		align-items: center;
		gap: clamp(10px, 4.5cqi, 16px);
		padding-block-start: clamp(6px, 7cqb, 9px);
	}

	.ws-card[data-shape='wide'] .ws-card__stat {
		flex: none;
		padding: 0;
		border: 0;
		gap: 5px;
	}

	.ws-card[data-shape='wide'] .ws-card__stat-icon {
		inline-size: 12px;
	}

	.ws-card[data-shape='wide'] .ws-card__stat-label {
		font-size: clamp(10px, 12cqb, 11.5px);
	}

	.ws-card[data-shape='wide'] .ws-card__stat-value {
		font-size: clamp(12px, 15cqb, 14px);
	}

	.ws-card__wide-note {
		margin-inline-start: auto;
		min-inline-size: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--_muted);
		font-size: clamp(10px, 12cqb, 11.5px);
		font-weight: 540;
	}

	/* ==========================================================
	 * 竖长卡片（1x2 / 1x3）
	 * ========================================================== */
	.ws-card[data-shape='tall'] {
		--_pad: clamp(10px, 9.5cqi, 15px);
	}

	.ws-card[data-shape='tall'] .ws-card__brand {
		flex-direction: column;
		align-items: flex-start;
		gap: 6px;
	}

	.ws-card[data-shape='tall'] .ws-card__title {
		font-size: clamp(11px, 13cqi, 14.5px);
	}

	.ws-card[data-shape='tall'] .ws-card__connected {
		flex-direction: column;
		align-items: flex-start;
		gap: 4px;
	}

	.ws-card[data-shape='tall'] .ws-card__connected-value {
		font-size: clamp(26px, 28cqi, 38px);
	}

	.ws-card[data-shape='tall'] .ws-card__footer {
		grid-template-columns: minmax(0, 1fr);
		gap: 7px;
	}

	.ws-card[data-shape='tall'] .ws-card__stat {
		padding: 0;
		border: 0;
	}

	.ws-card[data-shape='tall'] .ws-card__stat-value {
		font-size: clamp(12.5px, 14cqi, 15px);
	}

	/* ==========================================================
	 * 精细响应式兜底
	 * ========================================================== */
	@container (max-width: 265px) {
		.ws-card__wide-note {
			display: none;
		}
		.ws-card[data-shape='wide'] .ws-card__footer {
			justify-content: space-between;
		}
	}

	@container (max-width: 205px) {
		.ws-card[data-shape='large'] .ws-card__recent,
		.ws-card[data-shape='large'] .ws-card__total-note {
			display: none;
		}
	}

	@container (max-width: 175px) {
		.ws-card[data-shape='wide'] .ws-card__icon {
			display: none;
		}
		.ws-card[data-shape='large'] .ws-card__stat-label {
			display: none;
		}
	}

	@container (max-width: 96px) {
		.ws-card[data-shape='tall'] .ws-card__stat-label {
			display: none;
		}
	}

	@container (max-height: 70px) {
		.ws-single__icon {
			block-size: clamp(28px, 56cqb, 42px);
			border-radius: 23%;
		}
		.ws-single {
			gap: 2px;
		}
		.ws-card[data-shape='wide'] .ws-card__footer {
			display: none;
		}
	}
</style>
