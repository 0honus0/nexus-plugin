<script setup lang="ts">
	import { FileSpreadsheet, FileText, FolderOpen, Image } from '@lucide/vue';
	import type { PluginApplicationTileProps } from 'nexus-terminal/browser';
	import { UiActionCard } from 'nexus-terminal/browser/ui';
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import '../../../../shared/browser/styles/app-tile.css';
	import { language, messages } from './messages.js';

	defineProps<PluginApplicationTileProps>();
	const { locale } = useI18n({ useScope: 'global' });
	const labels = computed(() => messages[language(locale.value)]);
	const formats = [
		{ id: 'text', icon: FileText, extension: 'TXT', alternate: 'MD' },
		{ id: 'images', icon: Image, extension: 'PNG', alternate: 'JPG' },
		{ id: 'sheets', icon: FileSpreadsheet, extension: 'XLSX', alternate: 'CSV' },
	] as const;
</script>

<template>
	<UiActionCard class="app-tile file-manager-tile" :label="labels.title" :title="labels.title" @click="open">
		<span class="file-manager-tile__folder">
			<span class="file-manager-tile__tab" aria-hidden="true">
				<strong>{{ labels.title }}</strong><strong>{{ labels.tileTitle }}</strong>
			</span>
			<span class="file-manager-tile__pages">
				<span class="file-manager-tile__directory">
					<FolderOpen aria-hidden="true" :stroke-width="1.65" />
					<span class="file-manager-tile__directory-label">{{ labels.tile.folders }}</span>
					<span class="file-manager-tile__tree" aria-hidden="true"></span>
				</span>
				<span class="file-manager-tile__formats">
					<span
						v-for="format in formats"
						:key="format.id"
						class="file-manager-tile__format"
						:data-format="format.id"
					>
						<span class="file-manager-tile__file" aria-hidden="true"
							><component :is="format.icon" :stroke-width="1.55"
						/></span>
						<span class="file-manager-tile__kind">{{ labels.tile[format.id] }}</span>
						<span class="file-manager-tile__extension"
							>{{ format.extension
							}}<span class="file-manager-tile__alternate"> · {{ format.alternate }}</span></span
						>
					</span>
				</span>
			</span>
		</span>
	</UiActionCard>
</template>

<style scoped>
	.file-manager-tile {
		--file-ink: color-mix(in srgb, var(--ui-text) 86%, #a7703b);
		--file-rule: color-mix(in srgb, #c38e52 51%, var(--ui-surface));
		--file-paper: color-mix(in srgb, #e7b779 17%, var(--ui-surface));
		--file-folder: color-mix(in srgb, #c89145 78%, var(--ui-surface));
		--tile-bg: linear-gradient(
			146deg,
			color-mix(in srgb, var(--file-folder) 32%, var(--ui-surface)),
			color-mix(in srgb, var(--file-folder) 70%, var(--ui-surface))
		);
		--tile-ink: var(--file-ink);
		--tile-edge: color-mix(in srgb, var(--file-ink) 19%, transparent);
	}

	.file-manager-tile__folder {
		display: grid;
		grid-template-rows: max-content minmax(0, 1fr);
		box-sizing: border-box;
		block-size: 100%;
		padding: clamp(6px, 7cqmin, 15px) clamp(6px, 6cqmin, 14px) clamp(10px, 10cqmin, 21px);
	}

	.file-manager-tile__tab {
		position: relative;
		isolation: isolate;
		justify-self: start;
		display: grid;
		align-items: center;
		min-inline-size: 59%;
		max-inline-size: 100%;
		padding: clamp(4px, 4cqmin, 9px) clamp(16px, 15cqmin, 31px) clamp(5px, 4cqmin, 10px) clamp(7px, 8cqmin, 15px);
		color: #492a14;
		font-size: clamp(11px, 8.7cqmin, 18px);
		font-weight: 680;
		line-height: 1.05;
		letter-spacing: -0.022em;
	}

	.file-manager-tile__tab::before {
		position: absolute;
		z-index: -1;
		inset: 0;
		border-start-start-radius: clamp(4px, 5cqmin, 9px);
		background: linear-gradient(169deg, #ffcf7b, #eba249);
		clip-path: polygon(0 0, calc(100% - 15px) 0, 100% 100%, 0 100%);
		content: '';
	}

	.file-manager-tile__tab > strong + strong {
		display: none;
	}

	.file-manager-tile__pages {
		display: grid;
		grid-template-rows: minmax(0, 1fr);
		min-inline-size: 0;
		min-block-size: 0;
		overflow: hidden;
		border: 1px solid var(--file-rule);
		border-radius: 2px clamp(6px, 6cqmin, 11px) clamp(5px, 5cqmin, 9px) clamp(5px, 5cqmin, 9px);
		background: var(--file-paper);
		box-shadow:
			0 2px 0 -1px color-mix(in srgb, #f6d09b 44%, var(--ui-surface)),
			0 4px 0 -1px color-mix(in srgb, #bf884d 69%, var(--ui-surface)),
			0 6px 0 -2px color-mix(in srgb, #a36735 39%, var(--ui-surface));
	}

	.file-manager-tile__directory {
		display: none;
		color: color-mix(in srgb, var(--ui-text) 69%, #ba7330);
		background: color-mix(in srgb, var(--file-folder) 13%, var(--file-paper));
		font-size: 11px;
		font-weight: 630;
		line-height: 1.15;
	}

	.file-manager-tile__directory > svg {
		inline-size: 16px;
		block-size: 16px;
		color: color-mix(in srgb, var(--ui-text) 57%, #c48139);
	}

	.file-manager-tile__tree {
		position: relative;
		inline-size: 16px;
		block-size: 13px;
		margin-inline-start: 5px;
		border-inline-start: 1px solid currentColor;
		opacity: 0.46;
	}

	.file-manager-tile__tree::before,
	.file-manager-tile__tree::after {
		position: absolute;
		inset-inline-start: 0;
		inline-size: 100%;
		block-size: 1px;
		background: currentColor;
		content: '';
	}

	.file-manager-tile__tree::before {
		inset-block-start: 4px;
	}

	.file-manager-tile__tree::after {
		inset-block-end: 0;
		inline-size: 69%;
	}

	.file-manager-tile__formats {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		align-items: center;
		gap: clamp(2px, 3cqi, 5px);
		min-inline-size: 0;
		padding: clamp(3px, 5cqmin, 8px);
	}

	.file-manager-tile__format {
		--file-type: color-mix(in srgb, var(--ui-text) 53%, #b37641);
		display: grid;
		min-inline-size: 0;
		min-block-size: 0;
	}

	.file-manager-tile__format[data-format='images'] {
		--file-type: color-mix(in srgb, var(--ui-text) 53%, #a975a8);
	}

	.file-manager-tile__format[data-format='sheets'] {
		--file-type: color-mix(in srgb, var(--ui-text) 53%, #74a27d);
	}

	.file-manager-tile__file {
		display: grid;
		place-items: center;
		inline-size: 100%;
		min-inline-size: 0;
		aspect-ratio: 3 / 4;
		border: 1px solid color-mix(in srgb, var(--file-type) 25%, transparent);
		border-radius: clamp(3px, 3cqmin, 7px);
		background: color-mix(in srgb, var(--file-type) 10%, var(--file-paper));
		color: var(--file-type);
	}

	.file-manager-tile__file > svg {
		inline-size: 67%;
		block-size: auto;
		max-inline-size: 21px;
		aspect-ratio: 1;
	}

	.file-manager-tile__kind,
	.file-manager-tile__extension {
		display: none;
		white-space: nowrap;
	}

	@container (max-width: 145px) {
		.file-manager-tile__tab > strong:first-child {
			display: none;
		}

		.file-manager-tile__tab > strong + strong {
			display: block;
		}
	}

	@container (min-aspect-ratio: 3/2) and (min-width: 148px) {
		.file-manager-tile__pages {
			grid-template-columns: minmax(0, 0.65fr) minmax(0, 1fr);
		}

		.file-manager-tile__directory {
			display: grid;
			grid-template-columns: auto minmax(0, 1fr);
			align-content: center;
			align-items: center;
			gap: 4px;
			padding: 5px 7px;
			border-inline-end: 1px solid var(--file-rule);
		}

		.file-manager-tile__tree {
			grid-column: 1 / -1;
		}
	}

	@container (min-aspect-ratio: 3/2) and (max-width: 185px) {
		.file-manager-tile__directory {
			grid-template-columns: minmax(0, 1fr);
			justify-items: center;
			gap: 2px;
		}

		.file-manager-tile__tree {
			display: none;
		}
	}

	@container (min-aspect-ratio: 3/2) and (min-width: 230px) and (min-height: 104px) and (max-height: 175px) {
		.file-manager-tile__format {
			justify-items: center;
			row-gap: 5px;
		}

		.file-manager-tile__file {
			inline-size: min(100%, 33px);
		}

		.file-manager-tile__kind {
			display: block;
			font-size: 10px;
			font-weight: 620;
			line-height: 1.2;
		}
	}

	@container (min-height: 176px) {
		.file-manager-tile__pages {
			grid-template-rows: auto minmax(0, 1fr);
		}

		.file-manager-tile__directory {
			display: flex;
			align-items: center;
			gap: clamp(4px, 5cqmin, 8px);
			min-inline-size: 0;
			padding: clamp(5px, 7cqmin, 10px);
			border-block-end: 1px solid var(--file-rule);
		}

		.file-manager-tile__tree {
			display: none;
		}
	}

	@container (min-height: 176px) or ((max-width: 145px) and (min-height: 88px)) {
		.file-manager-tile__formats {
			grid-template-columns: minmax(0, 1fr);
			grid-template-rows: repeat(3, minmax(0, 1fr));
			align-items: stretch;
		}

		.file-manager-tile__format {
			grid-template-columns: minmax(0, clamp(14px, 21cqi, 20px)) minmax(0, 1fr);
			align-items: center;
			column-gap: clamp(3px, 5cqmin, 8px);
			border-block-end: 1px solid color-mix(in srgb, var(--file-rule) 65%, transparent);
		}

		.file-manager-tile__format:last-child {
			border-block-end: 0;
		}

		.file-manager-tile__kind {
			display: block;
			overflow: hidden;
			font-size: clamp(9px, 11cqi, 12px);
			font-weight: 580;
			text-overflow: ellipsis;
		}
	}

	@container (min-width: 160px) and (min-height: 176px) {
		.file-manager-tile__pages {
			grid-template-columns: minmax(0, 0.56fr) minmax(0, 1fr);
			grid-template-rows: minmax(0, 1fr);
		}

		.file-manager-tile__directory {
			display: flex;
			flex-direction: column;
			align-items: flex-start;
			justify-content: center;
			border-inline-end: 1px solid var(--file-rule);
			border-block-end: 0;
		}

		.file-manager-tile__directory > svg {
			inline-size: clamp(22px, 17cqi, 33px);
			block-size: auto;
		}

		.file-manager-tile__tree {
			display: block;
			inline-size: 22px;
			block-size: 20px;
		}

		.file-manager-tile__formats {
			gap: 0;
			padding-block: 4px;
		}

		.file-manager-tile__format {
			grid-template-columns: minmax(0, 25px) minmax(0, 1fr);
			grid-template-rows: auto auto;
			align-content: center;
			row-gap: 3px;
		}

		.file-manager-tile__file {
			grid-row: 1 / -1;
		}
	}

	@container (min-width: 190px) and (min-height: 204px) {
		.file-manager-tile__extension {
			display: block;
			overflow: hidden;
			font-size: clamp(8px, 5cqi, 10px);
			font-weight: 600;
			letter-spacing: 0.025em;
			color: color-mix(in srgb, var(--file-ink) 72%, var(--file-paper));
			text-overflow: ellipsis;
		}
	}

	@container (max-width: 78px) or (max-height: 81px) {
		.file-manager-tile__folder {
			padding: 5px 4px 9px;
		}

		.file-manager-tile__tab {
			padding: 4px 15px 4px 5px;
			font-size: 11px;
		}

		.file-manager-tile__formats {
			gap: 2px;
			padding-inline: 3px;
		}
	}

	@container (max-width: 68px) and (min-height: 88px) {
		.file-manager-tile__directory-label,
		.file-manager-tile__kind,
		.file-manager-tile__alternate {
			display: none;
		}

		.file-manager-tile__extension {
			display: block;
			font-size: 8.5px;
			font-weight: 650;
		}
	}

	@container (max-width: 55px) {
		.file-manager-tile__folder {
			grid-template-rows: minmax(0, 1fr);
			place-items: center;
			padding: 0;
		}

		.file-manager-tile__tab,
		.file-manager-tile__formats,
		.file-manager-tile__directory-label,
		.file-manager-tile__tree {
			display: none;
		}

		.file-manager-tile__pages {
			display: contents;
		}

		.file-manager-tile__directory {
			display: grid;
			place-items: center;
			padding: 0;
			border: 0;
			background: transparent;
		}

		.file-manager-tile__directory > svg {
			inline-size: min(16px, 50cqi);
			block-size: auto;
			color: var(--file-ink);
		}
	}
</style>
