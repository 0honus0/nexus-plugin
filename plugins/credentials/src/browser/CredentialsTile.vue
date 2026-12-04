<script setup lang="ts">
	import { KeyRound, LockKeyhole } from '@lucide/vue';
	import type { PluginApplicationTileProps } from 'nexus-terminal/browser';
	import { UiActionCard } from 'nexus-terminal/browser/ui';
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { messages } from './messages.js';

	const props = defineProps<PluginApplicationTileProps>();

	const { locale } = useI18n({ useScope: 'global' });
	const copy = computed(() => (locale.value.startsWith('zh') ? messages.zh : messages.en));
	const portrait = computed(() => props.size.rows > props.size.columns);
</script>

<template>
	<UiActionCard
		class="app-tile credentials-tile"
		:data-portrait="portrait || undefined"
		:label="copy.title"
		:title="copy.title"
		@click="open"
	>
		<span class="credentials-tile__layout">
			<span class="credentials-tile__identity">
				<span class="credentials-tile__icon" aria-hidden="true">
					<KeyRound :stroke-width="1.65" />
				</span>
				<span class="credentials-tile__title">
					<span class="credentials-tile__full-title">{{ copy.title }}</span>
					<span class="credentials-tile__short-title">{{ copy.tileTitle }}</span>
				</span>
			</span>
			<span class="credentials-tile__art" aria-hidden="true">
				<KeyRound :stroke-width="1.15" />
			</span>
			<span class="credentials-tile__summary">
				<span class="credentials-tile__item">
					<LockKeyhole aria-hidden="true" />
					<span>{{ copy.password }}</span>
				</span>
				<span class="credentials-tile__item">
					<KeyRound aria-hidden="true" />
					<span class="credentials-tile__key-full">{{ copy.tileKey }}</span>
					<span class="credentials-tile__key-short">{{ copy.tile.privateKey }}</span>
				</span>
			</span>
		</span>
	</UiActionCard>
</template>

<style src="../../../../shared/browser/styles/app-tile.css"></style>

<style scoped>
	.credentials-tile {
		--tile-bg: linear-gradient(
			145deg,
			color-mix(in srgb, var(--ui-app-violet) 14%, var(--ui-surface)),
			color-mix(in srgb, var(--ui-app-violet) 24%, var(--ui-surface))
		);
		--tile-ink: var(--ui-text);
		--tile-muted: color-mix(in srgb, var(--ui-text) 79%, var(--ui-app-violet));
		--tile-art: var(--ui-app-violet);
		--tile-edge: color-mix(in srgb, var(--tile-art) 31%, transparent);
		--_padding: clamp(7px, 7cqmin, 20px);
	}
	.credentials-tile__layout {
		position: relative;
		isolation: isolate;
		display: flex;
		flex-direction: column;
		justify-content: space-between;
		gap: clamp(5px, 5cqb, 12px);
		inline-size: 100%;
		block-size: 100%;
		padding: var(--_padding);
		box-sizing: border-box;
		overflow: hidden;
	}
	.credentials-tile__identity {
		z-index: 1;
		display: flex;
		align-items: center;
		gap: clamp(5px, 6cqmin, 11px);
		min-inline-size: 0;
	}
	.credentials-tile__icon {
		display: grid;
		flex: none;
		place-items: center;
		inline-size: clamp(22px, 24cqmin, 42px);
		aspect-ratio: 1;
		border: 1px solid var(--tile-edge);
		border-radius: clamp(6px, 9cqmin, 12px);
		background: color-mix(in srgb, var(--tile-ink) 10%, transparent);
		color: var(--tile-ink);
		transition: filter var(--ui-motion-duration, 140ms) ease;
	}
	.credentials-tile__icon > svg {
		inline-size: 62%;
		block-size: 62%;
	}
	.credentials-tile:hover .credentials-tile__icon {
		filter: brightness(1.06);
	}
	.credentials-tile__title {
		display: -webkit-box;
		min-inline-size: 0;
		max-inline-size: 100%;
		overflow: hidden;
		font-size: clamp(11px, 8cqi, 16px);
		font-weight: 650;
		line-height: 1.3;
		text-overflow: ellipsis;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
	}
	.credentials-tile__short-title,
	.credentials-tile__key-short {
		display: none;
	}
	.credentials-tile__art {
		position: absolute;
		z-index: 0;
		inset-block-start: 48%;
		inset-inline-end: var(--_padding);
		transform: translateY(-50%);
		display: grid;
		place-items: center;
		inline-size: min(36cqi, 46cqb, 120px);
		aspect-ratio: 1;
		color: var(--tile-art);
		opacity: 0.24;
		pointer-events: none;
	}
	.credentials-tile__art > svg {
		inline-size: 100%;
		block-size: 100%;
	}
	.credentials-tile__summary {
		z-index: 1;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: clamp(6px, 4cqmin, 14px);
		min-inline-size: 0;
	}
	.credentials-tile__item {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		min-inline-size: 0;
		max-inline-size: 100%;
		color: var(--tile-muted);
		font-size: clamp(10px, 6cqi, 14px);
		font-weight: 590;
		line-height: 1.2;
		overflow-wrap: anywhere;
	}
	.credentials-tile__item > svg {
		flex: none;
		inline-size: 1em;
		block-size: 1em;
	}
	.credentials-tile[data-portrait] .credentials-tile__layout {
		padding-block: clamp(9px, 6cqb, 18px);
	}
	.credentials-tile[data-portrait] .credentials-tile__identity {
		flex-wrap: wrap;
		justify-content: flex-start;
		text-align: start;
	}
	.credentials-tile[data-portrait] .credentials-tile__title {
		font-size: clamp(11px, 12cqi, 16px);
	}
	.credentials-tile[data-portrait] .credentials-tile__art {
		inset-block-start: 54%;
		inset-inline-end: max(2px, 4cqi);
		inline-size: min(60cqi, 28cqb, 122px);
		opacity: 0.27;
	}
	.credentials-tile[data-portrait] .credentials-tile__summary {
		flex-direction: column;
		align-items: flex-start;
		gap: clamp(5px, 4cqb, 10px);
	}
	.credentials-tile[data-portrait] .credentials-tile__item {
		font-size: clamp(10px, 11cqi, 14px);
	}
	@container (max-width: 109px) {
		.credentials-tile[data-portrait] .credentials-tile__layout {
			padding-inline: clamp(6px, 9cqi, 10px);
		}
		.credentials-tile:not([data-portrait]) .credentials-tile__full-title,
		.credentials-tile:not([data-portrait]) .credentials-tile__key-full {
			display: none;
		}
		.credentials-tile:not([data-portrait]) .credentials-tile__short-title,
		.credentials-tile:not([data-portrait]) .credentials-tile__key-short {
			display: inline;
		}
		.credentials-tile:not([data-portrait]) .credentials-tile__item > svg {
			display: none;
		}
	}
	@container (max-width: 76px) {
		.credentials-tile[data-portrait] .credentials-tile__full-title,
		.credentials-tile[data-portrait] .credentials-tile__key-full,
		.credentials-tile[data-portrait] .credentials-tile__item > svg {
			display: none;
		}
		.credentials-tile[data-portrait] .credentials-tile__short-title,
		.credentials-tile[data-portrait] .credentials-tile__key-short {
			display: inline;
		}
	}
	@container (max-width: 219px) and (min-height: 156px) {
		.credentials-tile:not([data-portrait]) .credentials-tile__summary {
			flex-direction: column;
			align-items: flex-start;
		}
		.credentials-tile:not([data-portrait]) .credentials-tile__item > svg {
			display: none;
		}
	}
</style>
