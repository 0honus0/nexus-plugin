<script setup lang="ts">
	import { defaultRangeExtractor, useVirtualizer } from '@tanstack/vue-virtual';
	import { ChevronDown, ChevronUp, Folder, LoaderCircle, Square, SquareCheck } from '@lucide/vue';
	import { useElementSize, useStorage } from '@vueuse/core';
	import { UiContextMenu, UiEmptyState } from 'nexus-terminal/browser/ui';
	import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
	import { fileSuffix } from './file-suffix.js';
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
		{ key: 'name', label: 'sortName', minimum: 100, maximum: 900, sort: 'name', initial: 240 },
		{ key: 'permissions', label: 'filePermissions', minimum: 70, maximum: 92, initial: 78 },
		{ key: 'type', label: 'fileType', minimum: 64, maximum: 100, sort: 'type', initial: 76 },
		{ key: 'size', label: 'fileSize', minimum: 60, maximum: 100, sort: 'size', initial: 72 },
		{ key: 'modified', label: 'fileModified', minimum: 100, maximum: 144, sort: 'modified', initial: 124 },
	] as const;
	type Column = (typeof columns)[number];
	const [, permissionsColumn, typeColumn, sizeColumn, modifiedColumn] = columns;
	const columnGap = 8;
	const cellPadding = 6;
	const scrollbarGutter = 6;
	const readableNameWidth = 140;
	const sizeLayoutWidth = readableNameWidth + sizeColumn.minimum + columnGap;
	const permissionsLayoutWidth = sizeLayoutWidth + permissionsColumn.minimum + columnGap;
	const typeLayoutWidth = permissionsLayoutWidth + typeColumn.minimum + columnGap;
	const fullLayoutWidth = typeLayoutWidth + modifiedColumn.initial + columnGap;
	const widths = useStorage<Partial<Record<Column['key'], number>>>('nexus.workspace.files.columns', {});
	const columnStyles = computed(() => ({
		'--file-column-gap': `${columnGap}px`,
		'--file-cell-padding': `${cellPadding}px`,
		...Object.fromEntries(
			columns.flatMap((column) => {
				const width = savedColumnWidth(column) ?? (column.key === 'name' ? undefined : column.initial);
				return width === undefined ? [] : [['--file-' + column.key + '-width', `${width}px`]];
			}),
		),
	}));
	const table = useTemplateRef<HTMLElement>('table');
	const { width: tableWidth } = useElementSize(table);
	const tableLayout = computed(() => {
		const width = (tableWidth.value - 2 * cellPadding) / (props.scale ?? 1) - scrollbarGutter;
		if (width >= fullLayoutWidth) return 'full';
		if (width >= typeLayoutWidth) return 'type';
		if (width >= permissionsLayoutWidth) return 'permissions';
		if (width >= sizeLayoutWidth) return 'size';
		return 'compact';
	});
	const showsType = computed(() => tableLayout.value === 'type' || tableLayout.value === 'full');
	let resizing: { column: Column; pointer: number; x: number; width: number; zoom: number } | undefined;

	function clampColumnWidth(column: Column, width: number) {
		return Math.round(Math.max(column.minimum, Math.min(column.maximum, width)));
	}

	function savedColumnWidth(column: Column) {
		const width = widths.value[column.key];
		return typeof width === 'number' && Number.isFinite(width) ? clampColumnWidth(column, width) : undefined;
	}

	function setColumnWidth(column: Column, width: number) {
		widths.value = { ...widths.value, [column.key]: clampColumnWidth(column, width) };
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
		const delta = (event.clientX - x) / zoom;
		// Columns anchored at the end are resized from their leading edge.
		setColumnWidth(column, width + (column.key === 'name' ? delta : -delta));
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
		virtualizer.value.getVirtualItems().map((item) => {
			const entry = props.entries[item.index];
			const suffix = fileSuffix(entry);
			return { item, entry, suffix, stem: entry.name.slice(0, entry.name.length - suffix.length) };
		}),
	);
	const pendingOffset = ref<number>();
	let visibleOffset = 0;

	function rememberScroll() {
		const viewport = list.value;
		if (props.enabled && viewport?.clientHeight) visibleOffset = viewport.scrollTop;
	}

	watch(
		() => props.enabled,
		(enabled) => {
			// A sheet can move the list into a hidden container before its props update.
			if (enabled) pendingOffset.value ??= visibleOffset;
		},
		{ flush: 'sync' },
	);
	watch(
		[pendingOffset, tableWidth, () => props.enabled],
		([offset, width, enabled]) => {
			// Column headers affect the scroll range once the visible table has been measured.
			if (offset === undefined || !width || !enabled || !list.value?.clientHeight) return;
			pendingOffset.value = undefined;
			virtualizer.value.scrollToOffset(offset);
			rememberScroll();
		},
		{ flush: 'post' },
	);

	async function focusEntry(index: number) {
		pendingFocus.value = index;
		virtualizer.value.scrollToIndex(index);
		// Enter can open the editor before the browser delivers the scroll event.
		rememberScroll();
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
						:is="sort.direction === 'asc' ? ChevronUp : ChevronDown"
						:size="13"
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
					:aria-valuemax="column.maximum"
					:aria-valuenow="savedColumnWidth(column) ?? column.initial"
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
				@scroll.passive="rememberScroll"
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
						v-for="{ item, entry, stem, suffix } in renderedRows"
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
							showsType,
							multiSelect,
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
						<span class="workspace-file-name" :data-ui-tooltip="displayName(entry)">
							<component
								v-if="multiSelect && !isParent(entry)"
								:is="selectedPaths.has(entry.path) ? SquareCheck : Square"
								class="workspace-file-check"
								:size="18"
								aria-hidden="true"
							/>
							<slot v-else name="icon" :entry="entry" />
							<span class="workspace-file-name-content">
								<span class="workspace-file-name-line">
									<span class="workspace-file-stem">{{ stem }}</span>
									<span v-if="suffix" class="workspace-file-extension">{{ suffix }}</span>
								</span>
								<span v-if="location(entry)" class="workspace-file-location">{{
									location(entry)
								}}</span>
							</span>
						</span>
						<span class="workspace-file-permissions">{{
							isParent(entry) ? '' : (entry.mode & 0o7777).toString(8).padStart(4, '0')
						}}</span>
						<span class="workspace-file-type">{{
							isParent(entry)
								? ''
								: entry.kind === 'directory'
									? t('directory')
									: suffix.toLowerCase() || '—'
						}}</span>
						<span class="workspace-file-size">{{
							isParent(entry)
								? ''
								: entry.kind === 'directory'
									? filesOnly || showsType
										? '—'
										: t('directory')
									: size(entry.size)
						}}</span>
						<span
							v-if="!isParent(entry)"
							class="workspace-file-modified"
							:data-ui-tooltip="entry.modifiedAt ? modifiedDate(entry.modifiedAt) : undefined"
							>{{ entry.modifiedAt ? modifiedDate(entry.modifiedAt) : '—' }}</span
						>
					</button>
				</div>
				<UiEmptyState class="file-list-empty" v-if="emptyTitle && !busy" :title="emptyTitle">
					<template #icon><Folder :size="18" /></template>
				</UiEmptyState>
			</div>
		</UiContextMenu>
		<div v-if="busy" class="workspace-file-loading" role="status" :aria-label="t('loadingFiles')">
			<LoaderCircle :size="20" aria-hidden="true" />
		</div>
	</div>
</template>

<style scoped>
	.workspace-file-viewport {
		--file-permissions-track: clamp(70px, var(--file-permissions-width), 15%);
		--file-type-track: clamp(64px, var(--file-type-width), 16%);
		--file-size-track: clamp(60px, var(--file-size-width), 15%);
		--file-modified-track: clamp(100px, var(--file-modified-width), 26%);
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
		--file-columns: minmax(0, 1fr) var(--file-permissions-track) var(--file-size-track);
	}
	.workspace-file-viewport[data-file-layout='type'] {
		--file-columns: minmax(0, 1fr) var(--file-permissions-track) var(--file-type-track) var(--file-size-track);
	}
	.workspace-file-viewport[data-file-layout='full'] {
		--file-columns: minmax(0, 1fr) var(--file-permissions-track) var(--file-type-track) var(--file-size-track)
			var(--file-modified-track);
	}
	.workspace-file-viewport[data-file-layout='full']
		:is(.workspace-file-column[data-column='name'], .workspace-file-name) {
		max-inline-size: var(--file-name-width, 100%);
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
		border-bottom: 1px solid color-mix(in srgb, var(--ui-border) 70%, transparent);
		background: transparent;
		color: var(--ui-text);
		font: inherit;
		font-size: 12.5px;
		line-height: 18px;
		text-align: start;
		border-radius: 7px;
		padding: 5px calc(4px / var(--workspace-file-scale, 1));
		cursor: pointer;
		transition: background-color calc(120ms * var(--ui-motion-scale, 1)) ease;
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
	.workspace-file-extension,
	.workspace-file-location {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-file-extension {
		flex: none;
		max-inline-size: 100%;
	}
	.workspace-file-location {
		font-size: 11px;
		font-weight: 400;
		line-height: 16px;
		color: var(--ui-muted);
	}
	.workspace-file-type,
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
	.workspace-file-permissions,
	.workspace-file-type {
		text-align: center;
	}
	.workspace-file-size,
	.workspace-file-modified {
		text-align: end;
	}
	[data-file-layout='compact'] :is(.workspace-file-size, .workspace-file-column[data-column='size']),
	:is([data-file-layout='compact'], [data-file-layout='size'])
		:is(.workspace-file-permissions, .workspace-file-column[data-column='permissions']),
	.workspace-file-viewport:not([data-file-layout='type'], [data-file-layout='full'])
		:is(.workspace-file-type, .workspace-file-column[data-column='type']),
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
	.workspace-file-column:is([data-column='permissions'], [data-column='type']) {
		justify-content: center;
	}
	.workspace-file-column:is([data-column='size'], [data-column='modified']) {
		justify-content: flex-end;
	}
	.workspace-file-column:is([data-column='size'], [data-column='modified']),
	.workspace-file-size,
	.workspace-file-modified {
		padding-inline-end: 4px;
	}
	.workspace-file-column button {
		display: flex;
		align-items: center;
		gap: 4px;
		border: 0;
		background: transparent;
		color: inherit;
		font: inherit;
		cursor: pointer;
		padding-inline: 0;
		white-space: nowrap;
	}
	.workspace-file-column[data-column='modified'] button {
		flex-direction: row-reverse;
	}
	.workspace-file-column button[aria-pressed='true'] {
		color: var(--ui-text);
	}
	.workspace-file-column-resizer {
		position: absolute;
		inset-block: 0;
		inset-inline-end: 0;
		inline-size: 10px;
		cursor: col-resize;
		touch-action: none;
	}
	.workspace-file-column-resizer:is(:hover, :focus-visible) {
		background: color-mix(in srgb, var(--ui-primary) 18%, transparent);
	}
	.workspace-file-column:not([data-column='name']) .workspace-file-column-resizer {
		inset-inline: -5px auto;
	}
	.workspace-file-viewport:is([data-files-only], :not([data-file-layout='compact'])) .workspace-file-list {
		min-height: 0;
		padding: 0;
		scrollbar-gutter: stable;
	}
	.workspace-file-viewport:is([data-files-only], :not([data-file-layout='compact'])) .workspace-file-row {
		padding-inline: calc(var(--file-cell-padding) / var(--workspace-file-scale, 1));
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
	@media (prefers-reduced-motion: no-preference) {
		html:not([data-ui-motion='reduced']) .workspace-file-loading svg {
			animation: workspace-file-spin calc(800ms * var(--ui-motion-scale, 1)) linear infinite;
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
	.workspace-file-check {
		flex: none;
		color: var(--ui-muted);
	}
	.is-selected .workspace-file-check {
		color: var(--ui-primary);
	}
	.file-list-empty[data-ui='empty-state'] {
		gap: 8px;
		padding: 22px 12px;
	}
	.file-list-empty :deep([data-ui-part='empty-state-icon']) {
		width: 36px;
		height: 36px;
		border-radius: 9px;
	}
	.file-list-empty :deep([data-ui-part='empty-state-title']) {
		font-size: 13px;
	}
</style>
