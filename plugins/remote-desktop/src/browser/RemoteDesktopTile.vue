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
		<span class="remote-desktop-tile__body" aria-hidden="true">
			<svg
				class="remote-desktop-tile__art"
				viewBox="0 0 100 78"
				fill="none"
				stroke="currentColor"
				stroke-width="3"
				stroke-linecap="round"
				stroke-linejoin="round"
			>
				<rect class="remote-desktop-tile__rear" x="29" y="8" width="61" height="42" rx="7" />
				<rect class="remote-desktop-tile__screen" x="10" y="21" width="64" height="43" rx="8" />
				<path d="M12 51h60M42 64v7m-13 0h26" opacity=".85" />
				<rect x="27" y="31" width="30" height="15" rx="3" stroke-width="2.2" />
				<path d="M28 36h28m-19 1v8" stroke-width="2.1" opacity=".8" />
			</svg>
			<span class="remote-desktop-tile__caption">
				<strong>{{ t('title') }}</strong>
				<small>RDP · VNC</small>
			</span>
		</span>
	</UiActionCard>
</template>

<style scoped>
	.remote-desktop-tile {
		--tile-bg: #caddeb;
		--tile-ink: #273d53;
		--tile-edge: #6888a24f;
		--_tile-art: #3e6485;
		--_tile-screen: #deebf5;
		--_tile-glow: #ffffff8f;
		--_tile-grad: linear-gradient(145deg, #e7edf5, var(--tile-bg) 70%, #b7d1df);
		--ui-action-card-background:
			radial-gradient(ellipse at 70% -9%, var(--_tile-glow), transparent 65%), var(--_tile-grad);
		box-shadow: inset 0 0 0 1px var(--tile-edge);
	}

	:where([data-ui-mode='dark']:not([data-ui-theme-mode='light']), [data-ui-theme-mode='dark']) .remote-desktop-tile {
		--tile-bg: #253d53;
		--tile-ink: #e1eef9;
		--tile-edge: #b5d2e660;
		--_tile-art: #a9d2ec;
		--_tile-screen: #3c576e;
		--_tile-glow: #91b4c448;
		--_tile-grad: linear-gradient(145deg, #33465b, var(--tile-bg) 73%, #315463);
	}

	.remote-desktop-tile__body {
		display: grid;
		grid-template-rows: minmax(0, 1fr) auto;
		place-items: center;
		width: 100%;
		height: 100%;
		padding: clamp(5px, 6cqmin, 16px);
		gap: 4px;
	}

	.remote-desktop-tile__art {
		width: min(54cqi, 49cqb, 104px);
		height: auto;
		color: var(--_tile-art);
		filter: drop-shadow(0 3px 5px #203f5a34);
	}

	.remote-desktop-tile__rear {
		fill: currentColor;
		fill-opacity: 0.13;
		stroke-opacity: 0.56;
	}

	.remote-desktop-tile__screen {
		fill: var(--_tile-screen);
	}

	.remote-desktop-tile__caption {
		display: grid;
		justify-items: center;
		width: 100%;
		gap: 4px;
	}

	.remote-desktop-tile__caption strong {
		max-width: 100%;
		overflow: hidden;
		font-size: clamp(11px, 13cqmin, 21px);
		font-weight: 700;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.remote-desktop-tile__caption small {
		font-size: clamp(8px, 6cqmin, 11px);
		font-weight: 620;
		letter-spacing: 0.06em;
		opacity: 0.78;
		white-space: nowrap;
	}

	@container (width < 100px) {
		.remote-desktop-tile__caption small {
			display: none;
		}
	}

	@container (aspect-ratio > 1.38) {
		.remote-desktop-tile__body {
			grid-template-columns: auto minmax(0, 1fr);
			grid-template-rows: minmax(0, 1fr);
			padding-inline: clamp(8px, 7cqi, 16px);
			gap: clamp(6px, 6cqi, 16px);
		}

		.remote-desktop-tile__caption {
			justify-items: start;
		}

		.remote-desktop-tile__art {
			width: min(29cqi, 63cqb, 96px);
		}
	}

	@container (width <= 58px) or (height <= 48px) {
		.remote-desktop-tile__body {
			grid-template: minmax(0, 1fr) / minmax(0, 1fr);
			padding: 0;
		}

		.remote-desktop-tile__art {
			width: min(76cqi, 70cqb, 36px);
		}

		.remote-desktop-tile__caption {
			display: none;
		}
	}
</style>
