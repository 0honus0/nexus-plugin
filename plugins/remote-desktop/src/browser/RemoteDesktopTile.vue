<script setup lang="ts">
	import type { PluginApplicationTileProps } from 'nexus-terminal/browser';
	import { UiActionCard } from 'nexus-terminal/browser/ui';
	import { useI18n } from 'vue-i18n';
	import '../../../../shared/browser/styles/app-tile.css';
	import { messages } from './messages.js';

	defineProps<PluginApplicationTileProps>();
	const { t } = useI18n({ useScope: 'local', messages });
</script>

<template>
	<UiActionCard class="app-tile remote-desktop-tile" :label="t('title')" :title="t('title')" @click="open">
		<span class="remote-desktop-tile__display" aria-hidden="true">
			<span class="remote-desktop-tile__wallpaper" />
			<span class="remote-desktop-tile__bezel"><span /></span>
		</span>
		<span class="remote-desktop-tile__bar">
			<strong class="remote-desktop-tile__title" aria-hidden="true">{{ t('title') }}</strong>
			<span class="remote-desktop-tile__protocols"><span>RDP</span><span>VNC</span></span>
		</span>
	</UiActionCard>
</template>

<style scoped>
	.remote-desktop-tile {
		--tile-bg: #101b40;
		--tile-ink: #f5faff;
		--tile-edge: #acc8ff60;
	}
	.remote-desktop-tile__display {
		position: absolute;
		inset: 0;
		overflow: hidden;
		border-radius: inherit;
		background:
			radial-gradient(ellipse at 86% 18%, #4369ff, transparent 62%),
			linear-gradient(141deg, #151043 5%, #162b8b 52%, #0a78b2);
	}
	.remote-desktop-tile__wallpaper {
		position: absolute;
		inset-block: 28% -61%;
		inset-inline: -19% -29%;
		border-radius: 51% 53% 14% 12% / 46% 48% 16% 14%;
		transform: rotate(-28deg);
		background:
			radial-gradient(ellipse at 68% 1%, #b0f8ff, #22d5f1 16%, transparent 45%),
			linear-gradient(168deg, #3a75fc 12%, #1496e5 30%, #063986 72%);
		box-shadow:
			inset 0 1px 2px #c9f9ff80,
			0 -5px 32px #2375fb66;
	}
	.remote-desktop-tile__wallpaper::after {
		position: absolute;
		inset-block: 21% -8%;
		inset-inline: -8% -22%;
		border-radius: 53% 47% 15% 10% / 43% 51% 12% 13%;
		transform: rotate(9deg);
		background:
			radial-gradient(ellipse at 65% 0%, #65d9fa, transparent 54%),
			linear-gradient(146deg, #184bd8 5%, #0a6cbc 53%, #093570 85%);
		box-shadow:
			inset 0 1px 2px #a6ecff80,
			0 -5px 22px #06399b78;
		content: '';
	}
	.remote-desktop-tile__bezel {
		position: absolute;
		inset: 0;
		border: 1px solid #acc8ff60;
		border-radius: inherit;
		box-shadow: inset 0 0 0 2px #020c4660;
	}
	.remote-desktop-tile__bezel > span {
		position: absolute;
		inset-block-start: 0;
		left: 50%;
		width: clamp(22px, 17cqi, 56px);
		height: clamp(6px, 4cqb, 10px);
		transform: translateX(-50%);
		border-radius: 0 0 5px 5px;
		background: #101a46;
		box-shadow: 0 1px 2px #c0daff33;
	}
	.remote-desktop-tile__bezel > span::after {
		position: absolute;
		inset: 50% auto auto 50%;
		width: 3px;
		height: 3px;
		transform: translate(-50%, -50%);
		border-radius: 50%;
		background: #7bb6f9;
		content: '';
	}
	.remote-desktop-tile__bar {
		position: absolute;
		inset: auto 1px 1px;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: clamp(4px, 2.8cqi, 10px);
		padding: clamp(7px, 4cqi, 15px) clamp(8px, 5cqi, 21px);
		border-top: 1px solid #b1d6ff66;
		background: linear-gradient(105deg, #102552, #0b2346);
	}
	.remote-desktop-tile__title {
		min-inline-size: 0;
		font-size: clamp(13px, 5.5cqi, 27px);
		font-weight: 690;
		line-height: 1.12;
		letter-spacing: -0.025em;
		text-wrap: balance;
	}
	.remote-desktop-tile__protocols {
		display: flex;
		flex: none;
		align-items: center;
		gap: 4px;
		color: #d1edff;
		font-size: clamp(9px, 3cqi, 12px);
		font-weight: 630;
		line-height: 1;
		letter-spacing: 0.04em;
	}
	.remote-desktop-tile__protocols > span {
		padding: 4px 5px;
		border: 1px solid #b5d9f752;
		border-radius: 4px;
		background: #6bace224;
	}
	@container (min-width: 160px) and (min-aspect-ratio: 5/4) {
		.remote-desktop-tile__bar {
			flex-wrap: nowrap;
		}
	}
	@container (min-aspect-ratio: 5/2) {
		.remote-desktop-tile__wallpaper {
			inset-block: 23% -140%;
			inset-inline: 24% -12%;
			transform: rotate(-16deg);
		}
		.remote-desktop-tile__bar {
			padding-block: clamp(5px, 6cqb, 11px);
		}
		.remote-desktop-tile__title {
			font-size: clamp(13px, min(6.1cqi, 26cqb), 23px);
		}
	}
	@container (max-width: 118px) or ((max-height: 82px) and (max-width: 206px)) {
		.remote-desktop-tile__bar {
			padding: 5px 6px;
		}
		.remote-desktop-tile__title {
			font-size: clamp(11px, 11cqi, 14px);
		}
		.remote-desktop-tile__protocols {
			display: none;
		}
	}
	@container (max-width: 70px) {
		.remote-desktop-tile__bar {
			padding-inline: 2px;
		}
	}
	@container (max-width: 57px) or (max-height: 48px) {
		.remote-desktop-tile__bar {
			display: none;
		}
	}
	@container (max-width: 57px) {
		.remote-desktop-tile__display {
			inset: 50% 4px auto;
			aspect-ratio: 4 / 3;
			transform: translateY(-50%);
			border-radius: 4px;
		}
		.remote-desktop-tile__bezel > span {
			display: none;
		}
	}
</style>
