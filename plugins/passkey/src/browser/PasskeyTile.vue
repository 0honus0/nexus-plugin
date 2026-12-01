<script setup lang="ts">
	import { Fingerprint } from '@lucide/vue';
	import type { PluginApplicationTileProps } from 'nexus-terminal/browser';
	import { UiActionCard } from 'nexus-terminal/browser/ui';
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { messages } from './messages.js';

	defineProps<PluginApplicationTileProps>();

	const { locale } = useI18n({ useScope: 'global' });
	const copy = computed(() => (locale.value.startsWith('zh') ? messages.zh : messages.en));
</script>

<template>
	<UiActionCard class="app-tile passkey-sensor" :label="copy.title" :title="copy.title" @click="open">
		<span class="passkey-sensor__panel">
			<span class="passkey-sensor__identity">
				<strong aria-hidden="true">{{ copy.title }}</strong>
				<span class="passkey-sensor__detail">{{ copy.tileDetail }}</span>
			</span>
			<span class="passkey-sensor__field" aria-hidden="true">
				<Fingerprint class="passkey-sensor__print" />
				<span class="passkey-sensor__reticle"></span>
			</span>
		</span>
	</UiActionCard>
</template>

<style src="../../../../shared/browser/app-tile.css"></style>

<style scoped>
	.passkey-sensor {
		container-name: passkey-tile;
		--tile-bg: linear-gradient(153deg, color-mix(in srgb, #10473a 92%, var(--ui-surface)), #0e2420 79%);
		--tile-ink: #e2fff2;
		--tile-edge: #85d7ae35;
		--_mint: #a1f5cd;
		--_etched: color-mix(in srgb, var(--_mint) 51%, transparent);
	}
	.passkey-sensor__panel {
		--_inset: clamp(7px, 9cqmin, 25px);
		position: relative;
		isolation: isolate;
		display: block;
		inline-size: 100%;
		block-size: 100%;
		overflow: hidden;
	}
	.passkey-sensor__identity {
		position: absolute;
		z-index: 1;
		inset-block-start: var(--_inset);
		inset-inline: var(--_inset);
		display: grid;
		gap: clamp(3px, 2.5cqmin, 8px);
		align-content: start;
	}
	.passkey-sensor__identity > strong {
		font-size: clamp(12px, 10.8cqmin, 34px);
		font-weight: 670;
		line-height: 1.08;
		letter-spacing: -0.04em;
		overflow-wrap: anywhere;
	}
	.passkey-sensor__detail {
		max-inline-size: 23ch;
		color: #a9daca;
		font-size: clamp(10px, 5.8cqmin, 15px);
		font-weight: 530;
		line-height: 1.2;
		text-wrap: pretty;
	}
	.passkey-sensor__field {
		position: absolute;
		display: grid;
		place-items: center;
		container-type: size;
		inset: 43% 0 0;
		overflow: hidden;
		color: var(--_mint);
		background:
			linear-gradient(transparent, #194a3e66), radial-gradient(ellipse at 62% 57%, #60db9b33, transparent 66%);
	}
	.passkey-sensor__field::after {
		content: '';
		position: absolute;
		inset-block-start: 9%;
		inset-inline-start: 8%;
		inline-size: 21%;
		block-size: 3px;
		background: repeating-linear-gradient(90deg, var(--_etched) 0 1px, transparent 1px 5px);
	}
	.passkey-sensor__print {
		position: absolute;
		inset-inline-start: 52%;
		inset-block-start: 50%;
		inline-size: min(80cqmin, 220px);
		block-size: auto;
		transform: translate(-50%, -50%) rotate(-12deg);
		stroke-width: clamp(0.8px, 1.15cqmin, 1.9px);
		filter: drop-shadow(1px 0 1px #84f4b459);
	}
	.passkey-sensor__print :deep(path) {
		vector-effect: non-scaling-stroke;
	}
	.passkey-sensor__reticle {
		position: absolute;
		inset: 12% 10% 13% 14%;
		pointer-events: none;
		color: var(--_etched);
	}
	.passkey-sensor__reticle::before,
	.passkey-sensor__reticle::after {
		content: '';
		position: absolute;
		inline-size: 22%;
		block-size: 25%;
		border: solid currentColor;
	}
	.passkey-sensor__reticle::before {
		inset: 0 0 auto auto;
		border-width: 1px 1px 0 0;
	}
	.passkey-sensor__reticle::after {
		inset: auto auto 0 0;
		border-width: 0 0 1px 1px;
	}

	@container passkey-tile (min-aspect-ratio: 7/5) {
		.passkey-sensor__identity {
			inset-block: var(--_inset);
			inset-inline-end: 53%;
			align-content: center;
		}
		.passkey-sensor__field {
			inset: 0 0 0 49%;
			background: radial-gradient(ellipse at 66% 55%, #60db9b39, transparent 78%);
		}
	}

	@container passkey-tile (max-width: 110px) or (max-height: 90px) {
		.passkey-sensor__detail {
			display: none;
		}
	}

	@container passkey-tile (width < 78px) {
		.passkey-sensor__panel {
			--_inset: 4px;
		}
		.passkey-sensor__identity > strong {
			font-size: 9px;
		}
	}

	@container passkey-tile (max-width: 110px) and (aspect-ratio < 7/5) {
		.passkey-sensor__field {
			inset-block-start: 36%;
		}
	}

	@container passkey-tile (width < 58px) or (height < 58px) {
		.passkey-sensor__identity,
		.passkey-sensor__reticle,
		.passkey-sensor__field::after {
			display: none;
		}
		.passkey-sensor__field {
			inset: 0;
			background: none;
		}
		.passkey-sensor__print {
			position: static;
			inline-size: min(71cqmin, 37px);
			transform: none;
			filter: none;
		}
	}
</style>
