<script setup lang="ts">
	import { defaultRangeExtractor, useVirtualizer } from '@tanstack/vue-virtual';
	import { ArrowDown, ArrowUp, Folder, LoaderCircle } from '@lucide/vue';
	import { useElementSize, useStorage } from '@vueuse/core';
	import { UiContextMenu, UiEmptyState } from 'nexus-terminal/browser/ui';
	import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
	import type {
		FileManagerListEntry,
		FileManagerListEmits,
		FileManagerListNavigation,
		FileManagerListProps,
		FileManagerListSlots,
	} from '../file-list-types.js';

	const props = defineProps<FileManagerListProps>();
	const emit = defineEmits<FileManagerListEmits>();
	defineSlots<FileManagerListSlots>();

	const columns = [
		{ key: 'name', label: 'sortName', minimum: 100, sort: 'name', initial: 240 },
		{ key: 'size', label: 'fileSize', minimum: 54, sort: 'size', initial: 76 },
		{ key: 'permissions', label: 'filePermissions', minimum: 70, initial: 86 },
		{ key: 'modified', label: 'fileModified', minimum: 86, sort: 'modified', initial: 144 },
	] as const;
	type Column = (typeof columns)[number];
	const [, sizeColumn, permissionsColumn, modifiedColumn] = columns;
	const columnGap = 6;
	const cellPadding = 6;
	const scrollbarGutter = 6;
	const readableNameWidth = 140;
	const sizeLayoutWidth = readableNameWidth + sizeColumn.minimum + columnGap;
	const permissionsLayoutWidth = sizeLayoutWidth + permissionsColumn.minimum + columnGap;
	const fullLayoutWidth = permissionsLayoutWidth + modifiedColumn.initial + columnGap;
	const widths = useStorage<Partial<Record<Column['key'], number>>>('nexus.workspace.files.columns', {});
	const columnStyles = computed(() => ({
		'--file-column-gap': `${columnGap}px`,
		'--file-cell-padding': `${cellPadding}px`,
		...Object.fromEntries(
			columns.flatMap((column) => {
				const width = widths.value[column.key];
				if (typeof width !== 'number' || !Number.isFinite(width)) return [];
				const pixels = Math.max(column.minimum, Math.min(900, width)) + 'px';
				return [['--file-' + column.key + '-width', pixels]];
			}),
		),
	}));
	const table = useTemplateRef<HTMLElement>('table');
	const { width: tableWidth } = useElementSize(table);
	const tableLayout = computed(() => {
		const width = (tableWidth.value - 2 * cellPadding) / (props.scale ?? 1) - scrollbarGutter;
		if (width >= fullLayoutWidth) return 'full';
		if (width >= permissionsLayoutWidth) return 'permissions';
		if (width >= sizeLayoutWidth) return 'size';
		return 'compact';
	});
	let resizing: { column: Column; pointer: number; x: number; width: number; zoom: number } | undefined;

	function setColumnWidth(column: Column, width: number) {
		widths.value = { ...widths.value, [column.key]: Math.round(Math.max(column.minimum, Math.min(900, width))) };
	}

	function beginColumnResize(event: PointerEvent, column: Column) {
		const handle = event.currentTarget as HTMLElement;
		const cell = handle.parentElement!;
		const width = cell.offsetWidth;
		if (event.button !== 0 || !width) return;
		resizing = {
			column,
			width,
			x: event.clientX,
			pointer: event.pointerId,
			zoom: cell.getBoundingClientRect().width / width,
		};
		handle.setPointerCapture(event.pointerId);
	}

	function resizeColumn(event: PointerEvent) {
		if (resizing?.pointer !== event.pointerId) return;
		const { column, width, zoom, x } = resizing;
		setColumnWidth(column, width + (event.clientX - x) / zoom);
	}

	function resizeColumnWithKeyboard(event: KeyboardEvent, column: Column) {
		const cell = (event.currentTarget as HTMLElement).parentElement!;
		setColumnWidth(column, cell.offsetWidth + (event.key === 'ArrowLeft' ? -12 : 12));
	}

	const list = useTemplateRef<HTMLDivElement>('list');
	const focused = ref<{ path: string; index: number }>();
	const pendingFocus = ref<number>();
	const focusedIndex = computed(() => {
		const row = focused.value;
		if (!row) return -1;
		return props.entries[row.index]?.path === row.path
			? row.index
			: props.entries.findIndex((entry) => entry.path === row.path);
	});
	const geometry = computed(() => {
		const entries = props.entries;
		const filesOnly = props.filesOnly;
		return {
			count: entries.length,

			getItemKey: (index: number) => entries[index].path,

			estimateSize: (index: number) => (location(entries[index]) ? (filesOnly ? 45 : 44) : filesOnly ? 37 : 30),

			gap: filesOnly ? 0 : 1,
			paddingStart: filesOnly ? 0 : 4,
			paddingEnd: filesOnly ? 0 : 8,
		};
	});
	const virtualizer = useVirtualizer<HTMLDivElement, HTMLButtonElement>(
		computed(() => {
			const pinned = [focusedIndex.value, pendingFocus.value ?? -1];
			return {
				...geometry.value,

				getScrollElement: () => list.value,

				overscan: 8,

				rangeExtractor: (range) =>
					[
						...new Set([
							...defaultRangeExtractor(range),
							...pinned.filter((index) => index >= 0 && index < range.count),
						]),
					].sort((a, b) => a - b),
			};
		}),
	);
	const renderedRows = computed(() =>
		virtualizer.value.getVirtualItems().map((item) => ({
			item,
			entry: props.entries[item.index],
		})),
	);
	const pendingOffset = ref<number>();
	watch(
		[pendingOffset, tableWidth, () => props.enabled],
		([offset, width, enabled]) => {
			// Column headers affect the scroll range once the visible table has been measured.
			if (offset === undefined || !width || !enabled || !list.value?.clientHeight) return;
			pendingOffset.value = undefined;
			virtualizer.value.scrollToOffset(offset);
		},
		{ flush: 'post' },
	);

	async function focusEntry(index: number) {
		pendingFocus.value = index;
		virtualizer.value.scrollToIndex(index);
		await nextTick();
		if (pendingFocus.value !== index) return;
		list.value?.querySelector<HTMLButtonElement>(`[data-file-index="${index}"]`)?.focus({ preventScroll: true });
		pendingFocus.value = undefined;
	}

	function scrollToOffset(offset: number) {
		pendingOffset.value = offset;
	}

	function onFocusOut(event: FocusEvent) {
		const target = event.relatedTarget;
		if (!(target instanceof Element) || !target.closest('.workspace-file-row') || !list.value?.contains(target))
			focused.value = undefined;
	}

	defineExpose({
		get viewport() {
			return list.value;
		},

		focusEntry,
		scrollToOffset,
	} satisfies FileManagerListNavigation);

	function suffix(entry: FileManagerListEntry): string {
		if (entry.kind === 'directory') return '';
		const end = /(?:\.tar\.(?:gz|bz2)|\.[a-z0-9+_-]{1,10})$/iu.exec(entry.name);
		return end && end.index > 0 ? end[0] : '';
	}

	function stem(entry: FileManagerListEntry): string {
		return entry.name.slice(0, entry.name.length - suffix(entry).length);
	}

	function location(entry: FileManagerListEntry): string | undefined {
		const path = entry.relativePath;
		const slash = path?.lastIndexOf('/') ?? -1;
		return slash > 0 ? path?.slice(0, slash) : undefined;
	}
</script>

<template>
	<div
		ref="table"
		class="workspace-file-viewport"
		:data-files-only="filesOnly || undefined"
		:data-file-layout="tableLayout"
		:style="columnStyles"
	>
		<div class="workspace-file-columns">
			<div v-for="column in columns" :key="column.key" class="workspace-file-column" :data-column="column.key">
				<button
					v-if="'sort' in column && sort"
					type="button"
					:aria-pressed="sort.field === column.sort"
					@click="emit('sort', column.sort)"
				>
					{{ t(column.label) }}
					<component
						v-if="sort.field === column.sort"
						:is="sort.direction === 'asc' ? ArrowUp : ArrowDown"
						:size="12"
						aria-hidden="true"
					/>
				</button>
				<span v-else>{{ t(column.label) }}</span>
				<span
					class="workspace-file-column-resizer"
					role="separator"
					aria-orientation="vertical"
					:aria-label="t('resizeFileColumn', { name: t(column.label) })"
					:aria-valuemin="column.minimum"
					:aria-valuemax="900"
					:aria-valuenow="widths[column.key] ?? column.initial"
					tabindex="0"
					@pointerdown.prevent="beginColumnResize($event, column)"
					@pointermove="resizeColumn"
					@lostpointercapture="resizing = undefined"
					@keydown.left.prevent="resizeColumnWithKeyboard($event, column)"
					@keydown.right.prevent="resizeColumnWithKeyboard($event, column)"
				/>
			</div>
		</div>
		<UiContextMenu :items="menuItems" :disabled="menuDisabled" @select="emit('menu', $event)">
			<div
				ref="list"
				class="workspace-file-list"
				:style="fileScaleStyle"
				:aria-busy="busy"
				:aria-label="t('files')"
				role="group"
				tabindex="0"
				@focusout="onFocusOut"
				@pointerdown.capture="emit('context', undefined)"
				@contextmenu.capture="emit('context', undefined)"
			>
				<div
					v-if="entries.length"
					class="workspace-file-rows"
					:style="{ height: virtualizer.getTotalSize() + 'px' }"
				>
					<button
						v-for="{ item, entry } in renderedRows"
						:key="entry.path"
						v-memo="[
							entry,
							item.index,
							item.start,
							item.size,
							selectedPaths.has(entry.path),
							cutPaths.has(entry.path),
							enabled,
							locale,
							filesOnly,
							draggable,
							dropPath === entry.path,
						]"
						class="workspace-file-row"
						type="button"
						tabindex="-1"
						:data-file-index="item.index"
						:data-file-path="entry.path"
						:style="{ height: item.size + 'px', transform: `translateY(${item.start}px)` }"
						:class="{
							'is-parent': isParent(entry),
							'is-directory': entry.kind === 'directory' && !isParent(entry),
							'is-selected': selectedPaths.has(entry.path),
							'is-cut': cutPaths.has(entry.path),
						}"
						:aria-label="isParent(entry) ? t('parentDirectory') : displayName(entry)"
						:aria-pressed="selectedPaths.has(entry.path)"
						:disabled="!enabled"
						:draggable="draggable && !isParent(entry)"
						:data-drop-target="dropPath === entry.path || undefined"
						@focus="focused = { path: entry.path, index: item.index }"
						@click="emit('select', entry, $event)"
						@dblclick="emit('open', entry, $event)"
						@keydown.enter="emit('enter', entry, $event)"
						@contextmenu="emit('prepare', entry)"
						@pointerdown="emit('context', entry)"
						@pointerenter="emit('prefetch', entry, $event)"
						@pointerleave="emit('cancelPrefetch')"
					>
						<span class="workspace-file-name" :title="displayName(entry)">
							<slot name="icon" :entry="entry" />
							<span class="workspace-file-name-content">
								<span class="workspace-file-name-line">
									<span class="workspace-file-stem">{{ stem(entry) }}</span>
									<span v-if="suffix(entry)" class="workspace-file-extension">{{
										suffix(entry)
									}}</span>
								</span>
								<span v-if="location(entry)" class="workspace-file-location">{{
									location(entry)
								}}</span>
							</span>
						</span>
						<span class="workspace-file-size">{{
							isParent(entry)
								? ''
								: entry.kind === 'directory'
									? filesOnly
										? '—'
										: t('directory')
									: size(entry.size)
						}}</span>
						<span class="workspace-file-permissions">{{
							isParent(entry) ? '' : (entry.mode & 0o7777).toString(8).padStart(4, '0')
						}}</span>
						<span
							v-if="!isParent(entry)"
							class="workspace-file-modified"
							:title="entry.modifiedAt ? modifiedDate(entry.modifiedAt) : undefined"
							>{{ entry.modifiedAt ? modifiedDate(entry.modifiedAt) : '—' }}</span
						>
					</button>
				</div>
				<UiEmptyState
					class="workspace-panel-empty"
					v-if="emptyTitle && !busy"
					:title="emptyTitle"
					:icon="Folder"
				/>
			</div>
		</UiContextMenu>
		<div v-if="busy" class="workspace-file-loading" role="status" :aria-label="t('loadingFiles')">
			<LoaderCircle :size="20" aria-hidden="true" />
		</div>
	</div>
</template>

<style scoped>
	.workspace-file-viewport {
		--file-size-track: clamp(54px, var(--file-size-width, 76px), 15%);
		--file-permissions-track: clamp(70px, var(--file-permissions-width, 86px), 17%);
		--file-modified-track: clamp(86px, var(--file-modified-width, 144px), 28%);
		--file-columns: minmax(0, 1fr);
		position: relative;
		display: grid;
		grid-template-rows: auto minmax(0, 1fr);
		grid-template-columns: minmax(0, 1fr);
		flex: 1 1 0;
		min-height: 0;
		overflow: clip;
	}
	.workspace-file-viewport[data-file-layout='size'] {
		--file-columns: minmax(0, 1fr) var(--file-size-track);
	}
	.workspace-file-viewport[data-file-layout='permissions'] {
		--file-columns: minmax(0, 1fr) var(--file-size-track) var(--file-permissions-track);
	}
	.workspace-file-viewport[data-file-layout='full'] {
		--file-name-space: calc(
			100% - var(--file-size-track) - var(--file-permissions-track) - var(--file-modified-track) - 3 *
				var(--file-column-gap)
		);
		--file-columns: min(var(--file-name-width, 100%), var(--file-name-space)) var(--file-size-track)
			var(--file-permissions-track) var(--file-modified-track);
	}
	.workspace-file-list {
		box-sizing: border-box;
		grid-row: 2;
		touch-action: pan-x pan-y;
		container: workspace-files / inline-size;
		min-height: 0;
		overflow: hidden auto;
		overflow-anchor: none;
		padding: 0 calc(4px / var(--workspace-file-scale, 1));
	}
	.workspace-file-rows {
		position: relative;
	}
	.workspace-file-row {
		position: absolute;
		inset: 0 0 auto;
		box-sizing: border-box;
		display: grid;
		grid-template-columns: var(--file-columns);
		align-items: center;
		column-gap: var(--file-column-gap);
		width: 100%;
		border: 0;
		background: transparent;
		color: var(--ui-text);
		font: inherit;
		font-size: 12.5px;
		line-height: 18px;
		text-align: start;
		border-radius: 7px;
		padding: 5px calc(4px / var(--workspace-file-scale, 1));
		cursor: pointer;
		transition: background-color 120ms ease;
	}
	.workspace-file-row:hover:not(:disabled) {
		background: color-mix(in srgb, var(--ui-text) 5.5%, transparent);
	}
	.workspace-file-row.is-selected {
		background: color-mix(in srgb, var(--ui-primary) 12%, transparent);
		box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-primary) 22%, transparent);
	}
	.workspace-file-row.is-directory .workspace-file-name {
		font-weight: 500;
	}
	.workspace-file-row.is-parent .workspace-file-name {
		color: var(--ui-muted);
		font-weight: 520;
		letter-spacing: 0.06em;
	}
	.workspace-file-row.is-cut {
		opacity: 0.45;
	}
	.workspace-file-row[data-drop-target] {
		outline: 2px dashed var(--ui-primary);
		outline-offset: -2px;
	}
	.workspace-file-row:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
	}
	.workspace-file-name {
		display: flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
	}
	.workspace-file-name-content {
		display: grid;
		min-width: 0;
		line-height: 18px;
	}
	.workspace-file-name-line {
		display: flex;
		min-width: 0;
	}
	.workspace-file-stem,
	.workspace-file-location {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-file-extension {
		flex: none;
	}
	.workspace-file-location {
		font-size: 11px;
		font-weight: 400;
		line-height: 16px;
		color: var(--ui-muted);
	}
	.workspace-file-size,
	.workspace-file-permissions,
	.workspace-file-modified {
		color: var(--ui-muted);
		font-size: 11px;
		line-height: 18px;
		font-variant-numeric: tabular-nums;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		opacity: 0.85;
	}
	[data-file-layout='compact'] :is(.workspace-file-size, .workspace-file-column[data-column='size']),
	:is([data-file-layout='compact'], [data-file-layout='size'])
		:is(.workspace-file-permissions, .workspace-file-column[data-column='permissions']),
	.workspace-file-viewport:not([data-file-layout='full'])
		:is(.workspace-file-modified, .workspace-file-column[data-column='modified']),
	.workspace-file-column-resizer {
		display: none;
	}
	.workspace-file-viewport[data-files-only] {
		margin: 0 14px;
		border: 1px solid var(--ui-border);
		border-radius: 10px;
	}
	.workspace-file-columns {
		display: none;
		grid-template-columns: var(--file-columns);
		column-gap: var(--file-column-gap);
		zoom: var(--workspace-file-scale, 1);
		padding-inline: calc(var(--file-cell-padding) / var(--workspace-file-scale, 1));
		min-block-size: 32px;
		border-bottom: 1px solid var(--ui-border);
		background: color-mix(in srgb, var(--ui-text) 4%, var(--ui-surface));
		color: var(--ui-muted);
		font-size: 11px;
		font-weight: 600;
		overflow: hidden;
		scrollbar-gutter: stable;
	}
	.workspace-file-viewport:is([data-files-only], :not([data-file-layout='compact'])) .workspace-file-columns {
		display: grid;
	}
	.workspace-file-column {
		display: flex;
		position: relative;
		min-width: 0;
		align-items: center;
	}
	.workspace-file-column button {
		display: flex;
		align-items: center;
		gap: 3px;
		border: 0;
		background: transparent;
		color: inherit;
		font: inherit;
		cursor: pointer;
		padding-inline: 0;
		white-space: nowrap;
	}
	.workspace-file-column-resizer {
		position: absolute;
		inset: 0 -5px 0 auto;
		inline-size: 10px;
		cursor: col-resize;
		touch-action: none;
	}
	.workspace-file-column-resizer:is(:hover, :focus-visible) {
		background: color-mix(in srgb, var(--ui-primary) 18%, transparent);
	}
	.workspace-file-column:last-child .workspace-file-column-resizer {
		inset-inline-end: 0;
	}
	.workspace-file-viewport:is([data-files-only], :not([data-file-layout='compact'])) .workspace-file-list {
		min-height: 0;
		padding: 0;
		scrollbar-gutter: stable;
	}
	.workspace-file-viewport:is([data-files-only], :not([data-file-layout='compact'])) .workspace-file-row {
		padding-inline: calc(var(--file-cell-padding) / var(--workspace-file-scale, 1));
		border-bottom: 1px solid color-mix(in srgb, var(--ui-border) 70%, transparent);
		border-radius: 0;
	}
	[data-file-layout='full'] .workspace-file-column-resizer {
		display: block;
	}
	.workspace-file-loading {
		position: absolute;
		grid-row: 2;
		inset: 0;
		display: grid;
		place-items: center;
		pointer-events: none;
		color: var(--ui-primary);
	}
	.workspace-file-loading svg {
		animation: workspace-file-spin 0.8s linear infinite;
	}
	@media (prefers-reduced-motion: reduce) {
		.workspace-file-loading svg {
			animation: none;
		}
	}
	@keyframes workspace-file-spin {
		to {
			transform: rotate(360deg);
		}
	}
	@container file-pane (max-width: 610px) {
		.workspace-file-viewport[data-files-only] {
			margin-inline: 10px;
		}
	}
</style>
