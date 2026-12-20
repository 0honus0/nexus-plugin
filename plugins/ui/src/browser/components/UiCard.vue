<script setup lang="ts">
	import type { UiCardProps } from '../component-types.js';
	import { vSelectableAction } from 'nexus-terminal/browser/ui';
	withDefaults(defineProps<UiCardProps>(), { tone: 'primary' });
	defineEmits<{ select: [] }>();
</script>

<template>
	<article class="ui-card" data-ui="card" :data-tone="tone">
		<button
			v-selectable-action
			type="button"
			class="extension-card__main"
			data-ui-part="card-main"
			:disabled="disabled"
			:aria-label="actionLabel"
			@click="$emit('select')"
		>
			<span v-if="icon || $slots.icon" class="extension-card__icon" data-ui-part="card-icon"
				><slot name="icon"><component :is="icon" class="extension-card__glyph" :size="23" /></slot
			></span>
			<span class="extension-card__body" data-ui-part="card-body" data-ui-selection="text">
				<span v-if="$slots['title-end']" class="extension-card__title-line" data-ui-part="card-title-line">
					<strong data-ui-part="card-title" :title="title">{{ title }}</strong>
					<span class="extension-card__title-end" data-ui-part="card-title-end"
						><slot name="title-end"
					/></span>
				</span>
				<strong v-else data-ui-part="card-title" :title="title">{{ title }}</strong>
				<span
					v-if="description || $slots.description"
					class="extension-card__description"
					data-ui-part="card-description"
					:title="description"
				>
					<slot name="description">{{ description }}</slot>
				</span>
				<span v-if="$slots.tags" class="extension-card__tags" data-ui-part="card-tags"
					><slot name="tags"
				/></span>
			</span>
		</button>
		<div
			v-if="$slots.aside || $slots.badge || $slots.actions"
			class="extension-card__side"
			data-ui-part="card-side"
		>
			<slot name="aside">
				<div v-if="$slots.badge"><slot name="badge" /></div>
				<div v-if="$slots.actions" class="extension-card__actions" data-ui-part="card-actions">
					<slot name="actions" />
				</div>
			</slot>
		</div>
		<div v-if="$slots.footer" class="extension-card__footer"><slot name="footer" /></div>
	</article>
</template>

<style scoped>
	.ui-card {
		--_card-accent: var(--ui-primary);
		--ui-button-subtle-border: var(--ui-card-border);
		--_card-surface: light-dark(color-mix(in srgb, var(--ui-surface) 30%, white), var(--ui-surface));
		--_card-shadow-color: light-dark(rgb(21 28 40 / 9%), transparent);
		position: relative;
		min-width: 0;
		display: flex;
		gap: 8px;
		border: 1px solid var(--ui-card-border, var(--ui-border));
		border-radius: var(--ui-card-radius, 16px);
		background: var(--ui-card-background, var(--_card-surface));
		color: var(--ui-text);
		box-shadow: 0 1px 2px var(--_card-shadow-color);
		transition:
			border-color var(--ui-motion-duration, 140ms),
			box-shadow var(--ui-motion-duration, 140ms);
	}
	.ui-card[data-tone='success'] {
		--_card-accent: var(--ui-success, #469885);
	}
	.ui-card:has(> .extension-card__footer) {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		row-gap: 0;
	}
	.ui-card:has(> .extension-card__footer):not(:has(> .extension-card__side)) > .extension-card__main {
		grid-column: 1 / -1;
	}
	.extension-card__footer {
		grid-column: 1 / -1;
		min-width: 0;
		padding: var(--ui-card-footer-padding, 0 14px 12px);
	}
	.ui-card[data-tone='warning'] {
		--_card-accent: var(--ui-warning, #bf8b39);
	}
	.ui-card[data-tone='danger'] {
		--_card-accent: var(--ui-danger, #ca5468);
	}
	.ui-card[data-tone='neutral'] {
		--_card-accent: var(--ui-muted);
	}
	.ui-card:has(.extension-card__main:not(:disabled)):hover {
		border-color: color-mix(in srgb, var(--_card-accent) 45%, var(--ui-border));
		box-shadow: 0 3px 9px var(--_card-shadow-color);
	}
	.ui-card:has(> .extension-card__main:not(:disabled):active) {
		box-shadow: 0 1px 2px var(--_card-shadow-color);
	}
	/* 主操作聚焦时标识整张卡片；独立操作按钮保留自己的焦点范围。 */
	.ui-card:has(> .extension-card__main:focus-visible) {
		outline: 2px solid var(--ui-primary);
		outline-offset: -3px;
	}
	.extension-card__main {
		all: unset;
		-webkit-tap-highlight-color: transparent;
		touch-action: manipulation;
		box-sizing: border-box;
		display: flex;
		flex: 1;
		align-items: center;
		gap: 12px;
		min-width: 0;
		padding: var(--ui-card-padding, 14px 16px);
		border-radius: inherit;
		cursor: pointer;
	}
	.extension-card__main:focus-visible {
		outline: none;
	}
	.extension-card__main:disabled {
		cursor: default;
		opacity: var(--ui-disabled-opacity, 0.55);
	}
	.extension-card__icon {
		display: grid;
		place-items: center;
		align-self: center;
		flex: none;
		width: 46px;
		height: 46px;
		border-radius: 14px;
		color: var(--_card-accent);
		background: color-mix(in srgb, var(--_card-accent) 10%, transparent);
	}
	.extension-card__glyph {
		width: var(--ui-card-icon-size, 23px);
		height: var(--ui-card-icon-size, 23px);
	}
	.extension-card__body {
		display: flex;
		flex-direction: column;
		min-width: 0;
		gap: 4px;
	}
	.extension-card__title-line {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
	}
	.extension-card__title-line strong {
		min-width: 0;
	}
	.extension-card__title-end {
		display: inline-flex;
		flex: none;
		align-items: center;
	}
	.extension-card__body strong {
		font-size: 14px;
		font-weight: 600;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.extension-card__description {
		font-size: 12px;
		color: var(--ui-muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.extension-card__tags {
		display: flex;
		flex-wrap: wrap;
		gap: 5px;
		margin-top: 1px;
	}
	.extension-card__side {
		display: flex;
		flex: none;
		flex-direction: column;
		align-items: flex-end;
		justify-content: center;
		gap: var(--ui-card-actions-gap, 4px);
		padding: 12px 12px 12px 0;
	}
	.extension-card__actions {
		display: flex;
	}
	.extension-card__actions:only-child {
		margin-top: auto;
	}
	@container (max-width:400px) {
		.extension-card__main {
			padding: var(--ui-card-padding, 12px 8px 12px 12px);
			gap: 10px;
		}
		.extension-card__icon {
			width: 35px;
			height: 35px;
			border-radius: 10px;
		}
		.extension-card__side {
			padding: 10px 6px 10px 0;
		}
		.extension-card__body strong {
			font-size: 13px;
		}
	}
</style>
