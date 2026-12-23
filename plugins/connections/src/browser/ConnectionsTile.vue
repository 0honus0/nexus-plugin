<script setup lang="ts">
	import { Server } from '@lucide/vue';
	import { computed, onMounted } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { UiActionCard } from 'nexus-terminal/browser/ui';
	import type { PluginApplicationTileProps } from 'nexus-terminal/browser';

	import { ConnectionTypeSchema } from '../shared/connection-types';
	import type { ConnectionsClient } from './connections-client-api.js';
	import { messages } from './messages.js';

	const props = defineProps<PluginApplicationTileProps & { runtime: ConnectionsClient }>();
	const { t, n } = useI18n({ useScope: 'local', messages });

	const { catalog, loaded } = props.runtime;
	const saved = computed(() => catalog.value.connections.length);
	const savedCount = computed(() => formatCount(saved.value));
	const single = computed(() => props.size.columns === 1 && props.size.rows === 1);
	const shape = computed(() => {
		const { columns, rows } = props.size;
		if (columns === 1 && rows === 1) return 'single';
		if (rows === 1) return columns === 2 ? 'pair' : 'wide';
		if (columns === 1) return 'tall';
		return 'large';
	});

	const groups = computed(() => {
		const counts = { ssh: 0, rdp: 0, vnc: 0 };
		for (const { type } of catalog.value.connections) counts[type]++;
		return ConnectionTypeSchema.options.map((type) => ({
			type,
			count: counts[type],
		}));
	});

	const activeSegments = computed(() => groups.value.filter((g) => g.count > 0));

	function formatCount(count: number) {
		if (!loaded.value) return '—';
		return count < 1000 ? n(count) : n(count, { notation: 'compact', maximumFractionDigits: 0 });
	}

	onMounted(() => {
		if (loaded.value) return;
		const { signal } = props.view;
		void props.runtime.reload(signal);
	});
</script>

<template>
	<UiActionCard
		class="connections-tile"
		:data-shape="shape"
		:data-single="single || undefined"
		:label="t('title')"
		:title="t('title') + ' · ' + (loaded ? n(saved) : '—') + ' ' + t('tile.saved')"
		@click="open"
	>
		<!-- 1x1 纯净马卡龙天蓝釉面图标 -->
		<span v-if="single" class="conn-single">
			<span class="conn-single__icon" aria-hidden="true">
				<Server :stroke-width="1.75" />
				<span v-if="loaded && saved > 0" class="conn-single__badge">{{ savedCount }}</span>
			</span>
			<span class="conn-single__title">{{ t('title') }}</span>
		</span>

		<!-- 多尺寸均衡无嵌套马卡龙卡片 -->
		<span v-else class="conn-card" :data-shape="shape">
			<span v-if="shape !== 'pair'" class="conn-card__watermark" aria-hidden="true">
				<Server :stroke-width="1.1" />
			</span>

			<!-- 头部：左侧图标标题；大卡 & 宽卡右上对称锚定总数 -->
			<span class="conn-card__head">
				<span class="conn-card__brand">
					<span class="conn-card__icon" aria-hidden="true"><Server :stroke-width="1.8" /></span>
					<strong class="conn-card__title">{{ t('title') }}</strong>
				</span>

				<span v-if="shape === 'pair'" class="conn-card__total-note"
					>{{ savedCount }} {{ t('tile.saved') }}</span
				>
				<span v-else-if="shape === 'large' || shape === 'wide'" class="conn-card__total-corner">
					<strong :style="{ '--count-chars': savedCount.length }">{{ savedCount }}</strong>
					<span>{{ t('tile.saved') }}</span>
				</span>
			</span>

			<!-- 中段比例视觉条（大卡 / 竖卡 / 宽卡全统一） -->
			<span v-if="shape !== 'pair'" class="conn-card__visual">
				<span v-if="shape === 'tall'" class="conn-card__tall-total">
					<strong :style="{ '--count-chars': savedCount.length }">{{ savedCount }}</strong>
					<span>{{ t('tile.saved') }}</span>
				</span>
				<span class="conn-card__bar" aria-hidden="true">
					<span v-if="!activeSegments.length" class="conn-card__bar-empty" />
					<i
						v-for="seg in activeSegments"
						:key="seg.type"
						:data-type="seg.type"
						:style="{ flexGrow: seg.count }"
					/>
				</span>
			</span>

			<!-- 底部协议指标行（无框套框，宽卡与大卡全展示完整协议名） -->
			<span v-if="shape === 'pair'" class="conn-card__numbers">
				<span v-for="group in groups" :key="group.type" :title="loaded ? n(group.count) : undefined">
					<strong>{{ formatCount(group.count) }}</strong>
					<span>{{ t('types.' + group.type) }}</span>
				</span>
			</span>
			<span v-else class="conn-card__footer">
				<span v-for="group in groups" :key="group.type" class="conn-card__stat" :data-type="group.type">
					<span class="conn-card__stat-meta">
						<i class="conn-card__dot" aria-hidden="true" />
						<span class="conn-card__stat-label">{{ t('types.' + group.type) }}</span>
					</span>
					<strong class="conn-card__stat-value" :title="loaded ? n(group.count) : undefined">
						{{ formatCount(group.count) }}
					</strong>
				</span>
			</span>
		</span>
	</UiActionCard>
</template>

<style scoped>
	/*!
	 * Copyright 2014 The Nunito Project Authors (https://github.com/googlefonts/nunito)
	 * Licensed under the SIL Open Font License, Version 1.1 (http://scripts.sil.org/OFL)
	 */
	@font-face {
		font-family: 'Nunito';
		font-style: normal;
		font-weight: 600 800;
		font-display: swap;
		src: url('./nunito-numerals.woff2') format('woff2');
		unicode-range: U+0030-0039;
	}

	.connections-tile {
		--_accent: light-dark(#3b78d6, #78aef6);
		--_ink: light-dark(#1c355b, #ebf4ff);
		--_muted: light-dark(#4e6a92, #adc5e6);
		--_art: light-dark(#6b9ce2, #86b6f6);
		--_edge: light-dark(rgba(116, 160, 224, 0.42), rgba(128, 178, 246, 0.28));
		--_hairline: light-dark(rgba(28, 53, 91, 0.11), rgba(212, 232, 255, 0.12));
		--_ssh: light-dark(#7c52d4, #c49aff);
		--_rdp: light-dark(#2570d8, #78bcff);
		--_vnc: light-dark(#0d8f82, #5edcc9);
		--ui-action-card-background: linear-gradient(
			150deg,
			light-dark(#eef6ff, #1d2d48),
			light-dark(#d9e9fd, #283f64)
		);
		--ui-action-card-text: var(--_ink);
		position: relative;
		container-type: size;
		box-shadow:
			inset 0 1px 0 var(--ui-tile-rim, rgba(255, 255, 255, 0.86)),
			inset 0 0 0 1px var(--_edge);
	}

	.connections-tile:not([data-single])::before {
		content: '';
		position: absolute;
		inset: 0;
		z-index: 0;
		border-radius: inherit;
		background: var(--ui-tile-bloom, none);
		pointer-events: none;
	}

	/* 适配 4 套桌面风格 */
	:where([data-ui-desktop-style='glass']) .connections-tile:not([data-single]) {
		--ui-action-card-background: linear-gradient(
			150deg,
			light-dark(rgba(236, 246, 255, 0.56), rgba(32, 64, 114, 0.46)),
			light-dark(rgba(202, 226, 255, 0.36), rgba(24, 48, 88, 0.38))
		);
		--_edge: light-dark(rgba(255, 255, 255, 0.92), rgba(140, 194, 255, 0.34));
		--_hairline: light-dark(rgba(28, 53, 91, 0.12), rgba(212, 232, 255, 0.16));
		backdrop-filter: blur(14px) saturate(155%);
		-webkit-backdrop-filter: blur(14px) saturate(155%);
	}

	:where([data-ui-desktop-style='ceramic']) .connections-tile:not([data-single]) {
		--ui-action-card-background: linear-gradient(
			160deg,
			light-dark(#ffffff, #1d2230),
			light-dark(#f4f7fc, #212a3b)
		);
		--_ink: light-dark(#1e2a40, #edf3fc);
		--_muted: light-dark(#5c6c86, #9eb2ce);
		--_edge: light-dark(rgba(176, 194, 222, 0.55), rgba(132, 166, 218, 0.24));
		--_hairline: light-dark(rgba(30, 42, 64, 0.09), rgba(237, 243, 252, 0.1));
	}

	:where([data-ui-desktop-style='cream']) .connections-tile:not([data-single]) {
		--ui-action-card-background: linear-gradient(
			150deg,
			light-dark(#f2f4f2, #232c36),
			light-dark(#e2e8ea, #2c3846)
		);
		--_ink: light-dark(#283848, #edf3f8);
		--_muted: light-dark(#5b6e7f, #aec0d4);
		--_edge: light-dark(rgba(156, 178, 196, 0.44), rgba(154, 184, 212, 0.26));
		--_hairline: light-dark(rgba(40, 56, 72, 0.1), rgba(237, 243, 248, 0.11));
	}

	/* ==========================================================
	 * 1x1 桌面图标
	 * ========================================================== */
	.connections-tile[data-single] {
		--ui-action-card-background: transparent;
		--ui-action-card-text: var(--ui-text);
		box-shadow: none;
		overflow: visible;
	}

	.conn-single {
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

	.conn-single__icon {
		position: relative;
		display: grid;
		place-items: center;
		block-size: clamp(44px, min(72cqi, 66cqb), 60px);
		aspect-ratio: 1;
		border-radius: 26%;
		background:
			radial-gradient(ellipse 85% 60% at 24% 8%, rgba(255, 255, 255, 0.36), transparent 62%),
			linear-gradient(
				152deg,
				light-dark(color-mix(in srgb, var(--_accent) 72%, #fff), color-mix(in srgb, var(--_accent) 84%, #fff)),
				light-dark(var(--_accent), color-mix(in srgb, var(--_accent) 72%, #000))
			);
		color: #ffffff;
		box-shadow:
			inset 0 1.5px 1px rgba(255, 255, 255, 0.48),
			inset 0 -1.5px 2px rgba(0, 0, 0, 0.14),
			0 10px 22px -6px color-mix(in srgb, var(--_accent) 44%, transparent),
			0 2px 6px -1px color-mix(in srgb, var(--_accent) 22%, transparent);
		transition: transform var(--ui-motion-duration, 140ms) cubic-bezier(0.22, 1, 0.36, 1);
	}

	.conn-single__icon > svg {
		inline-size: 52%;
		block-size: 52%;
	}

	.conn-single__badge {
		position: absolute;
		inset-block-start: -4px;
		inset-inline-end: -5px;
		display: grid;
		place-items: center;
		min-inline-size: 18px;
		block-size: 18px;
		padding-inline: 5px;
		border-radius: 999px;
		background: light-dark(#ffffff, #1e2942);
		color: var(--_accent);
		font-family: 'Nunito', var(--ui-font-family, system-ui);
		font-size: 10px;
		font-weight: 800;
		font-variant-numeric: tabular-nums;
		line-height: 1;
		box-shadow:
			0 2px 6px rgba(28, 53, 91, 0.2),
			inset 0 0 0 1px color-mix(in srgb, var(--_accent) 26%, transparent);
	}

	@media (hover: hover) {
		.connections-tile[data-single]:hover .conn-single__icon {
			transform: translate3d(0, -2px, 0) scale3d(1.04, 1.04, 1);
		}
	}

	.connections-tile[data-single]:active .conn-single__icon {
		transform: scale3d(0.95, 0.95, 1);
	}

	.conn-single__title {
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
	 * 多尺寸开放通透马卡龙卡片（均衡数量排布，无框套框）
	 * ========================================================== */
	.conn-card {
		--_pad: clamp(11px, 7.6cqmin, 19px);
		position: relative;
		isolation: isolate;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
		gap: clamp(8px, 5cqb, 16px);
		inline-size: 100%;
		block-size: 100%;
		padding: var(--_pad);
		box-sizing: border-box;
		overflow: hidden;
	}

	.conn-card__watermark {
		position: absolute;
		z-index: 0;
		inset-block-start: 46%;
		inset-inline-end: max(-6px, calc(var(--_pad) * 0.2));
		display: grid;
		place-items: center;
		inline-size: min(44cqi, 50cqb, 128px);
		aspect-ratio: 1;
		color: var(--_art);
		opacity: 0.11;
		pointer-events: none;
		transform: translateY(-50%) rotate(-10deg);
	}

	.conn-card__watermark > svg {
		inline-size: 88%;
		block-size: 88%;
	}

	.conn-card__head {
		position: relative;
		z-index: 1;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: clamp(8px, 4cqmin, 12px);
		min-inline-size: 0;
	}

	.conn-card__brand {
		display: flex;
		align-items: center;
		gap: clamp(7px, 4.8cqmin, 11px);
		min-inline-size: 0;
		flex: 1 1 auto;
	}

	.conn-card__icon {
		display: grid;
		flex: none;
		place-items: center;
		inline-size: clamp(24px, 20cqmin, 36px);
		aspect-ratio: 1;
		border-radius: clamp(8px, 7cqmin, 11px);
		background:
			radial-gradient(ellipse 85% 65% at 24% 8%, rgba(255, 255, 255, 0.36), transparent 64%),
			linear-gradient(150deg, color-mix(in srgb, var(--_accent) 78%, #fff), var(--_accent));
		color: #ffffff;
		box-shadow:
			inset 0 1px 0 rgba(255, 255, 255, 0.45),
			0 6px 14px -6px color-mix(in srgb, var(--_accent) 52%, transparent);
	}

	.conn-card__icon > svg {
		inline-size: 56%;
		block-size: 56%;
	}

	.conn-card__title {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: clamp(12px, 7.5cqi, 15.5px);
		font-weight: 650;
		letter-spacing: -0.015em;
		line-height: 1.25;
	}

	/* 右上角对称数量锚点（大卡 & 宽卡） */
	.conn-card__total-corner {
		flex: none;
		display: flex;
		align-items: baseline;
		gap: 5px;
		text-align: end;
	}

	.conn-card__total-corner > strong {
		font-family: 'Nunito', var(--ui-font-family, system-ui);
		font-size: clamp(22px, min(22cqmin, calc(120cqi / max(2.4, var(--count-chars)))), 38px);
		font-weight: 800;
		line-height: 0.92;
		letter-spacing: -0.04em;
		font-variant-numeric: tabular-nums;
		color: var(--_ink);
	}

	.conn-card__total-corner > span {
		color: var(--_muted);
		font-size: clamp(10px, 4.8cqmin, 12px);
		font-weight: 560;
		white-space: nowrap;
	}

	/* 中段比例视觉条 */
	.conn-card__visual {
		position: relative;
		z-index: 1;
		display: grid;
		gap: clamp(7px, 4cqb, 11px);
		min-inline-size: 0;
	}

	.conn-card__tall-total {
		display: flex;
		align-items: baseline;
		gap: 6px;
		min-inline-size: 0;
	}

	.conn-card__tall-total > strong {
		font-family: 'Nunito', var(--ui-font-family, system-ui);
		font-size: clamp(24px, 28cqi, 36px);
		font-weight: 800;
		line-height: 0.94;
		letter-spacing: -0.04em;
		font-variant-numeric: tabular-nums;
	}

	.conn-card__tall-total > span {
		color: var(--_muted);
		font-size: clamp(10px, 11cqi, 12px);
		font-weight: 560;
		white-space: nowrap;
	}

	.conn-card__bar {
		display: flex;
		gap: 3px;
		block-size: clamp(6px, 3.6cqmin, 8px);
		padding: 1.5px;
		border-radius: 999px;
		background: color-mix(in srgb, var(--_ink) 8%, transparent);
		overflow: hidden;
	}

	.conn-card__bar > i {
		display: block;
		min-inline-size: 8px;
		block-size: 100%;
		border-radius: 999px;
		background: var(--_metric);
	}

	.conn-card__bar-empty {
		flex: 1;
		border-radius: 999px;
		background: color-mix(in srgb, var(--_ink) 12%, transparent);
	}

	/* 底部细线三列协议统计（无嵌套小盒） */
	.conn-card__footer {
		position: relative;
		z-index: 1;
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		min-inline-size: 0;
		padding-block-start: clamp(8px, 4.8cqb, 13px);
		border-block-start: 1px solid var(--_hairline);
	}

	.conn-card__stat {
		display: grid;
		justify-items: center;
		align-content: center;
		gap: clamp(3px, 2cqb, 6px);
		min-inline-size: 0;
		padding-inline: clamp(4px, 2cqmin, 8px);
	}

	.conn-card__stat + .conn-card__stat {
		border-inline-start: 1px solid var(--_hairline);
	}

	.conn-card__stat-meta {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		min-inline-size: 0;
	}

	.conn-card [data-type='ssh'] {
		--_metric: var(--_ssh);
	}

	.conn-card [data-type='rdp'] {
		--_metric: var(--_rdp);
	}

	.conn-card [data-type='vnc'] {
		--_metric: var(--_vnc);
	}

	.conn-card__dot {
		inline-size: 7px;
		block-size: 7px;
		border-radius: 50%;
		background: var(--_metric);
		flex: none;
	}

	.conn-card__stat-label {
		color: var(--_muted);
		font-size: clamp(10px, 4.8cqmin, 11.5px);
		font-weight: 600;
		line-height: 1.1;
		white-space: nowrap;
	}

	.conn-card__stat-value {
		font-family: 'Nunito', var(--ui-font-family, system-ui);
		font-size: clamp(16px, 11cqmin, 24px);
		font-weight: 800;
		line-height: 1;
		font-variant-numeric: tabular-nums;
		color: var(--_ink);
	}

	/* 2 × 1：保留图标，三项计数共用基线。 */
	.conn-card[data-shape='pair'] {
		--_pad: clamp(5px, 10cqb, 13px) clamp(8px, 5.5cqi, 16px);
		gap: 3px;
	}

	.conn-card[data-shape='pair'] .conn-card__icon {
		inline-size: clamp(17px, 26cqb, 29px);
		border-radius: 30%;
	}

	.conn-card[data-shape='pair'] .conn-card__title {
		font-size: clamp(12px, 6.4cqi, 15px);
	}

	.conn-card[data-shape='pair'] .conn-card__total-note {
		color: var(--_muted);
		font-size: clamp(10px, 5cqi, 12px);
		font-weight: 500;
		white-space: nowrap;
	}

	.conn-card__numbers {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		margin-inline: -2cqi;
		text-align: center;
	}

	.conn-card__numbers > span {
		display: grid;
		gap: clamp(1px, 3cqb, 4px);
		line-height: 1.1;
		color: var(--_muted);
		font-size: clamp(10px, 5.3cqi, 12px);
		font-weight: 550;
	}

	.conn-card__numbers > span + span {
		border-inline-start: 1px solid var(--_hairline);
	}

	.conn-card__numbers strong {
		color: var(--_ink);
		font-size: clamp(13px, min(21cqb, 9cqi), 24px);
		line-height: 1;
		font-weight: 700;
		font-variant-numeric: tabular-nums;
	}

	@container (max-width: 260px) {
		.conn-card[data-shape='pair']:lang(en) .conn-card__total-note {
			display: none;
		}
	}

	@container (max-width: 176px) {
		.conn-card[data-shape='pair'] .conn-card__total-note {
			display: none;
		}
	}

	@container (max-height: 64px) {
		.conn-card[data-shape='pair'] {
			--_pad: 3px 8px;
		}
		.conn-card__numbers > span {
			gap: 1px;
		}
		.conn-card__numbers strong {
			font-size: 13px;
		}
	}

	/* ==========================================================
	 * 宽扁卡片（3x1 及更宽）：上下两层，完整清晰展示协议分布
	 * ========================================================== */
	.conn-card[data-shape='wide'] {
		--_pad: clamp(9px, 10cqb, 13px) clamp(12px, 5.5cqi, 16px);
		gap: clamp(5px, 6cqb, 8px);
	}

	.conn-card[data-shape='wide'] .conn-card__watermark {
		inset-block-start: 52%;
		inline-size: min(26cqi, 72cqb, 74px);
		opacity: 0.08;
	}

	.conn-card[data-shape='wide'] .conn-card__icon {
		inline-size: clamp(24px, 32cqb, 30px);
		border-radius: clamp(8px, 10cqb, 10px);
	}

	.conn-card[data-shape='wide'] .conn-card__title {
		font-size: clamp(12px, 6.2cqi, 15px);
	}

	.conn-card[data-shape='wide'] .conn-card__total-corner > strong {
		font-size: clamp(19px, 24cqb, 26px);
	}

	.conn-card[data-shape='wide'] .conn-card__total-corner > span {
		font-size: clamp(10px, 12cqb, 11.5px);
	}

	.conn-card[data-shape='wide'] .conn-card__bar {
		block-size: 4.5px;
		padding: 1px;
	}

	.conn-card[data-shape='wide'] .conn-card__footer {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: clamp(6px, 3cqi, 14px);
		padding-block-start: 0;
		border-block-start: 0;
	}

	.conn-card[data-shape='wide'] .conn-card__stat {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		padding-inline: 0;
		border-inline-start: 0;
	}

	.conn-card[data-shape='wide'] .conn-card__dot {
		inline-size: 6px;
		block-size: 6px;
	}

	.conn-card[data-shape='wide'] .conn-card__stat-label {
		font-size: clamp(10px, 12cqb, 11.5px);
	}

	.conn-card[data-shape='wide'] .conn-card__stat-value {
		font-size: clamp(12px, 15cqb, 14.5px);
	}

	/* ==========================================================
	 * 竖长卡片（1x2 / 1x3）
	 * ========================================================== */
	.conn-card[data-shape='tall'] {
		--_pad: clamp(10px, 9.5cqi, 15px);
		gap: clamp(6px, 3.8cqb, 12px);
	}

	.conn-card[data-shape='tall'] .conn-card__brand {
		flex-direction: column;
		align-items: flex-start;
		gap: 6px;
	}

	.conn-card[data-shape='tall'] .conn-card__title {
		font-size: clamp(11px, 13cqi, 14.5px);
	}

	.conn-card[data-shape='tall'] .conn-card__bar {
		block-size: 5px;
	}

	.conn-card[data-shape='tall'] .conn-card__footer {
		grid-template-columns: minmax(0, 1fr);
		gap: 7px;
	}

	.conn-card[data-shape='tall'] .conn-card__stat {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding-inline: 0;
		border-inline-start: 0;
	}

	.conn-card[data-shape='tall'] .conn-card__stat-value {
		font-size: clamp(12.5px, 14cqi, 15px);
	}

	/* ==========================================================
	 * 精细响应式兜底
	 * ========================================================== */
	@container (max-width: 195px) {
		.conn-card[data-shape='large'] .conn-card__total-corner > span,
		.conn-card[data-shape='wide'] .conn-card__total-corner > span {
			display: none;
		}
	}

	@container (max-width: 175px) {
		.conn-card[data-shape='wide'] .conn-card__icon {
			display: none;
		}
		.conn-card[data-shape='wide'] .conn-card__stat-label,
		.conn-card[data-shape='large'] .conn-card__stat-label {
			font-size: 9px;
		}
	}

	@container (max-width: 96px) {
		.conn-card[data-shape='tall'] .conn-card__stat-label {
			display: none;
		}
	}

	@container (max-height: 70px) {
		.conn-single__icon {
			block-size: clamp(28px, 56cqb, 42px);
			border-radius: 23%;
		}
		.conn-single {
			gap: 2px;
		}
		.conn-card[data-shape='wide'] .conn-card__visual,
		.conn-card[data-shape='wide'] .conn-card__footer {
			display: none;
		}
	}
</style>
