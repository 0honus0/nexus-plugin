<script setup lang="ts">
	import { KeyRound, LockKeyhole } from '@lucide/vue';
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
	<UiActionCard class="app-tile credentials-index" :label="copy.title" :title="copy.title" @click="open">
		<span class="credentials-index__page">
			<strong class="credentials-index__title" aria-hidden="true">{{ copy.title }}</strong>
			<strong class="credentials-index__title credentials-index__title-short" aria-hidden="true">
				{{ copy.tileTitle }}
			</strong>
			<span class="credentials-index__entries">
				<span class="credentials-index__row">
					<LockKeyhole aria-hidden="true" />
					<span>{{ copy.password }}</span>
				</span>
				<span class="credentials-index__row">
					<KeyRound aria-hidden="true" />
					<span class="credentials-index__key">{{ copy.tileKey }}</span>
					<span class="credentials-index__key-short">{{ copy.tile.privateKey }}</span>
				</span>
			</span>
			<span class="credentials-index__glyph" aria-hidden="true"><KeyRound /></span>
		</span>
	</UiActionCard>
</template>

<style src="../../../../shared/browser/app-tile.css"></style>

<style scoped>
	.credentials-index {
		--tile-bg: color-mix(in srgb, var(--ui-surface) 85%, #a256d7);
		--tile-ink: color-mix(in srgb, var(--ui-text) 91%, #632c89);
		--_accent: color-mix(in srgb, var(--tile-ink) 54%, #944bc9);
		--_rule: color-mix(in srgb, var(--_accent) 35%, var(--tile-bg));
		--_binding: color-mix(in srgb, #853bc5 88%, var(--tile-ink));
	}
	.credentials-index__page {
		--_spine: clamp(7px, 7cqi, 18px);
		--_inset: clamp(6px, 7cqmin, 22px);
		display: grid;
		grid-template-rows: auto minmax(0, 1fr);
		align-content: center;
		gap: clamp(5px, 5cqmin, 18px);
		position: relative;
		box-sizing: border-box;
		inline-size: 100%;
		block-size: 100%;
		padding: var(--_inset) var(--_inset) var(--_inset) calc(var(--_spine) + var(--_inset));
		background: linear-gradient(137deg, color-mix(in srgb, var(--_binding) 12%, transparent), transparent 67%);
	}
	.credentials-index__page::before {
		content: '';
		position: absolute;
		inset-block: 0;
		inset-inline-start: 0;
		inline-size: var(--_spine);
		background:
			radial-gradient(circle, #fff8 0 1px, transparent 1.5px) center 4px / 100% 13px repeat-y,
			linear-gradient(90deg, transparent 65%, #20033625),
			var(--_binding);
	}
	.credentials-index__title {
		min-inline-size: 0;
		font-size: clamp(11px, 8.9cqmin, 32px);
		font-weight: 660;
		letter-spacing: -0.035em;
		line-height: 1.1;
		overflow-wrap: anywhere;
	}
	.credentials-index__entries {
		display: grid;
		grid-template-rows: repeat(2, minmax(0, 1fr));
		align-self: end;
		inline-size: 100%;
		block-size: min(100%, clamp(34px, 48cqb, 150px));
		border-block-end: 1px solid var(--_rule);
	}
	.credentials-index__row {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		align-items: center;
		column-gap: clamp(3px, 4cqi, 14px);
		min-block-size: 0;
		padding-inline: clamp(1px, 2cqi, 6px);
		border-block-start: 1px solid var(--_rule);
		font-size: clamp(10px, 6.9cqmin, 18px);
		font-weight: 590;
		line-height: 1.08;
	}
	.credentials-index__row > span {
		text-align: end;
		text-wrap: balance;
	}
	.credentials-index__row > svg {
		inline-size: clamp(11px, 10.5cqmin, 30px);
		block-size: auto;
		stroke-width: 1.6;
		color: var(--_accent);
	}
	.credentials-index__key-short,
	.credentials-index__title-short,
	.credentials-index__glyph {
		display: none;
	}

	@container (min-aspect-ratio: 8/5) and (min-width: 150px) {
		.credentials-index__page {
			grid-template-columns: minmax(0, 1fr) minmax(0, 1.16fr);
			grid-template-rows: minmax(0, 1fr);
			align-items: center;
			gap: clamp(8px, 7cqmin, 22px);
		}
		.credentials-index__entries {
			align-self: center;
			block-size: 100%;
		}
	}

	@container (max-width: 93px) {
		.credentials-index__page {
			--_inset: 6px;
			--_spine: 6px;
		}
	}

	@container (width < 88px) {
		.credentials-index__page {
			--_inset: 4px;
			--_spine: 4px;
			gap: 4px;
		}
		.credentials-index__title {
			font-size: clamp(8.5px, 12.5cqi, 10.5px);
		}
		.credentials-index__row {
			column-gap: 2px;
			padding-inline: 0;
			font-size: 8.5px;
			letter-spacing: -0.02em;
		}
		.credentials-index__row > svg {
			inline-size: 8px;
		}
	}

	@container (width < 69px) {
		.credentials-index__page {
			--_inset: 3px;
		}
		.credentials-index__title:not(.credentials-index__title-short),
		.credentials-index__key {
			display: none;
		}
		.credentials-index__title-short,
		.credentials-index__key-short {
			display: block;
		}
		.credentials-index__row {
			margin-inline-start: -4px;
			column-gap: 2px;
			font-size: 8px;
		}
		.credentials-index__row > svg {
			inline-size: 7px;
		}
	}

	@container (width < 58px) or (height < 58px) {
		.credentials-index__page {
			display: grid;
			place-items: center;
			grid-template: 1fr / 1fr;
			padding: 3px;
		}
		.credentials-index__page::before,
		.credentials-index__title,
		.credentials-index__entries {
			display: none;
		}
		.credentials-index__glyph {
			display: grid;
			place-items: center;
			inline-size: min(70cqmin, 36px);
			aspect-ratio: 1;
			border: 1px solid var(--_accent);
			border-inline-start-width: 4px;
			border-radius: 22%;
			color: var(--_accent);
		}
		.credentials-index__glyph > svg {
			inline-size: 68%;
			block-size: auto;
		}
	}
</style>
