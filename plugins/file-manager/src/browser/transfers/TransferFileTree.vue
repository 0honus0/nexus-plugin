<script setup lang="ts">
	import type { VNodeChild } from 'vue';
	import FileIcon from '../files/FileIcon.vue';
	import type { TransferFileNode } from './transfer-view';

	withDefaults(
		defineProps<{
			entries: readonly TransferFileNode[];
			n: (value: number) => string;
			depth?: number;
		}>(),
		{ depth: 0 },
	);
	defineSlots<{ action?: (props: { path: string }) => VNodeChild }>();
</script>

<template>
	<ul role="list" class="workspace-transfer-file-tree" :style="{ '--transfer-file-depth': depth }">
		<li v-for="(entry, index) in entries" :key="entry.key">
			<details v-if="entry.children?.length" :open="depth === 0 && index === 0">
				<summary class="workspace-transfer-file-row">
					<span class="workspace-transfer-file-name">
						<FileIcon :name="entry.name" kind="directory" />
						<bdi :data-ui-tooltip="entry.name">{{ entry.name }}</bdi>
					</span>
				</summary>
				<TransferFileTree :entries="entry.children" :n="n" :depth="depth + 1">
					<template #action="{ path }"><slot name="action" :path="path" /></template>
				</TransferFileTree>
			</details>
			<div v-else class="workspace-transfer-file-row">
				<span class="workspace-transfer-file-name">
					<FileIcon :name="entry.name" :kind="entry.children ? 'directory' : 'file'" />
					<bdi :data-ui-tooltip="entry.key">{{ entry.name }}</bdi>
				</span>
				<span
					v-if="entry.progress !== undefined"
					class="workspace-transfer-file-progress"
					:data-progress="entry.progress"
					>{{ n(entry.progress) }}%</span
				>
				<slot name="action" :path="entry.key" />
			</div>
		</li>
	</ul>
</template>

<style scoped>
	.workspace-transfer-file-tree {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.workspace-transfer-file-row {
		display: flex;
		min-block-size: 37px;
		min-inline-size: 0;
		align-items: center;
		gap: 8px;
		padding-inline: var(--transfer-file-inset, 10px);
		padding-inline-start: calc(var(--transfer-file-inset, 10px) + min(16px * var(--transfer-file-depth), 40%));
		border-block-start: 1px solid var(--transfer-hairline, var(--ui-border));
		color: var(--ui-text);
		font-size: 12.5px;
		line-height: 18px;
	}
	summary.workspace-transfer-file-row {
		font-weight: 550;
		list-style: none;
		cursor: pointer;
		user-select: none;
	}
	summary.workspace-transfer-file-row::-webkit-details-marker {
		display: none;
	}
	summary.workspace-transfer-file-row:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
	}
	@media (hover: hover) {
		summary.workspace-transfer-file-row:hover {
			background: color-mix(in srgb, var(--ui-text) 5%, transparent);
		}
	}
	.workspace-transfer-file-name {
		display: flex;
		min-inline-size: 0;
		flex: 1;
		align-items: center;
		gap: 6px;
	}
	.workspace-transfer-file-name > bdi {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-transfer-file-progress {
		color: var(--ui-muted);
		font-size: 11.5px;
		font-weight: 510;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.workspace-transfer-file-progress[data-progress='100'] {
		color: var(--ui-text);
	}
	.workspace-transfer-file-progress[data-progress]:not([data-progress='0'], [data-progress='100']) {
		color: var(--ui-primary);
	}
</style>
