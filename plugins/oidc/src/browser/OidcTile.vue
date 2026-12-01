<script setup lang="ts">
	import { Globe, Link2, SquareTerminal } from '@lucide/vue';
	import type { PluginApplicationTileProps } from 'nexus-terminal/browser';
	import { UiActionCard } from 'nexus-terminal/browser/ui';
	import { useI18n } from 'vue-i18n';
	import '../../../../shared/browser/app-tile.css';
	import { messages } from './messages.js';

	defineProps<PluginApplicationTileProps>();
	const { t } = useI18n({ useScope: 'local', messages });
</script>

<template>
	<UiActionCard class="app-tile oidc-ticket" :label="t('title')" :title="t('title')" @click="open">
		<span class="oidc-ticket__paper">
			<span class="oidc-ticket__identity">
				<span class="oidc-ticket__kind">{{ t('singleSignOn') }}</span>
				<span class="oidc-ticket__title"><strong>OpenID</strong><span>Connect</span></span>
			</span>
			<span class="oidc-ticket__foil" aria-hidden="true">
				<span class="oidc-ticket__links"><i></i><i></i></span>
			</span>
			<span class="oidc-ticket__route">
				<span class="oidc-ticket__endpoint"><Globe />{{ t('provider') }}</span>
				<span class="oidc-ticket__track" aria-hidden="true"></span>
				<span class="oidc-ticket__endpoint"><SquareTerminal />Nexus</span>
			</span>
			<span class="oidc-ticket__compact"> <Link2 aria-hidden="true" /><strong>OIDC</strong> </span>
		</span>
	</UiActionCard>
</template>

<style scoped>
	.oidc-ticket {
		--tile-bg: color-mix(in srgb, #f3cda0 12%, var(--ui-surface));
		--tile-ink: color-mix(in srgb, #85553c 12%, var(--ui-text));
		--foil: #cf512f;
		--foil-dark: #8f311f;
		--pad: clamp(8px, 7cqmin, 22px);
	}
	.oidc-ticket__paper {
		display: grid;
		grid-template: minmax(0, 1fr) auto / minmax(0, 1fr) minmax(0, 0.92fr);
		block-size: 100%;
	}
	.oidc-ticket__identity {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		justify-content: space-between;
		min-width: 0;
		padding: var(--pad);
	}
	.oidc-ticket__kind {
		color: color-mix(in srgb, var(--tile-ink) 77%, var(--tile-bg));
		font-size: clamp(10px, 4cqmin, 13px);
		font-weight: 500;
		line-height: 1.3;
	}
	.oidc-ticket__title {
		display: grid;
		gap: 0.04em;
		font-size: clamp(14px, min(9cqi, 20cqb), 39px);
		letter-spacing: -0.045em;
		line-height: 1.15;
	}
	.oidc-ticket__title strong {
		font-weight: 660;
	}
	.oidc-ticket__title > span {
		font-weight: 410;
	}
	.oidc-ticket__foil {
		position: relative;
		display: grid;
		isolation: isolate;
		place-items: center;
		overflow: hidden;
		background:
			repeating-linear-gradient(113deg, transparent 0 8px, #fff1 8px 9px, transparent 9px 14px),
			linear-gradient(145deg, #ee8250, var(--foil) 58%, #ad412d);
		container-type: size;
	}
	.oidc-ticket__links {
		position: relative;
		display: block;
		width: min(94cqi, 95cqb);
		aspect-ratio: 1;
		transform: rotate(-39deg);
	}
	.oidc-ticket__links > i {
		position: absolute;
		left: 28%;
		top: 7%;
		width: 44%;
		height: 57%;
		box-sizing: border-box;
		border: clamp(2px, 5.8cqmin, 12px) solid #ffebd1;
		border-radius: 999px;
	}
	.oidc-ticket__links > i + i {
		top: 38%;
		border-color: var(--foil-dark);
	}
	.oidc-ticket__links::after {
		position: absolute;
		content: '';
		top: 41%;
		left: 28%;
		width: clamp(2px, 5.8cqmin, 12px);
		height: 10%;
		background: #ffebd1;
	}
	.oidc-ticket__route {
		grid-column: 1 / -1;
		display: flex;
		align-items: center;
		gap: clamp(4px, 3cqi, 11px);
		padding: clamp(6px, 5cqmin, 15px) var(--pad);
		border-top: 1px dashed color-mix(in srgb, var(--tile-ink) 30%, transparent);
		font-size: clamp(10px, 4.4cqmin, 13px);
		font-weight: 540;
		line-height: 1.15;
	}
	.oidc-ticket__endpoint {
		display: inline-flex;
		align-items: center;
		gap: 0.42em;
	}
	.oidc-ticket__endpoint svg {
		width: 1.15em;
		height: 1.15em;
		flex: none;
	}
	.oidc-ticket__track {
		flex: 1;
		height: 1px;
		background: color-mix(in srgb, var(--tile-ink) 28%, transparent);
	}
	.oidc-ticket__compact {
		display: none;
	}
	@container (max-aspect-ratio: 4/5) {
		.oidc-ticket__paper {
			grid-template: minmax(0, 1fr) minmax(0, 1.3fr) auto / minmax(0, 1fr);
		}
		.oidc-ticket__identity {
			justify-content: center;
			gap: clamp(4px, 3cqi, 10px);
		}
		.oidc-ticket__title {
			font-size: clamp(14px, 16cqi, 40px);
		}
	}
	@container (max-width: 130px) {
		.oidc-ticket__route {
			flex-wrap: wrap;
			gap: 4px;
		}
		.oidc-ticket__track {
			display: none;
		}
		.oidc-ticket__endpoint {
			flex-basis: 100%;
		}
	}
	@container (max-width: 145px) and (max-height: 210px) {
		.oidc-ticket__kind,
		.oidc-ticket__route {
			display: none;
		}
	}
	@container (max-height: 130px) {
		.oidc-ticket__route {
			display: none;
		}
		.oidc-ticket__paper {
			grid-template: minmax(0, 1fr) / minmax(0, 1.18fr) minmax(0, 1fr);
		}
		.oidc-ticket__identity {
			justify-content: center;
			gap: 5px;
		}
	}
	@container (max-height: 74px) {
		.oidc-ticket__kind {
			display: none;
		}
		.oidc-ticket__identity {
			padding: 4px 7px;
		}
	}
	@container ((max-width: 123px) and (max-height: 139px)) or (max-width: 62px) {
		.oidc-ticket__paper {
			display: block;
		}
		.oidc-ticket__identity,
		.oidc-ticket__route,
		.oidc-ticket__foil {
			display: none;
		}
		.oidc-ticket__compact {
			display: flex;
			flex-direction: column;
			align-items: center;
			justify-content: center;
			gap: clamp(2px, 5cqmin, 7px);
			height: 100%;
			background: linear-gradient(140deg, #e79261, var(--foil));
			color: #301c13;
			font-size: clamp(11px, 16cqmin, 18px);
			font-weight: 640;
		}
		.oidc-ticket__compact svg {
			width: min(62cqi, 50cqb);
			height: min(62cqi, 50cqb);
			color: #431f14;
			stroke-width: 1.6;
		}
	}
	@container (max-width: 55px) {
		.oidc-ticket__compact strong {
			display: none;
		}
	}
</style>
