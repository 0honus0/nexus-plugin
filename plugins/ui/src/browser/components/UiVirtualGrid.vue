<script setup lang="ts" generic="T extends object">
	import { defaultRangeExtractor, useVirtualizer } from '@tanstack/vue-virtual';
	import { useResizeObserver } from '@vueuse/core';
	import { ChevronDown } from '@lucide/vue';
	import { computed, nextTick, reactive, ref, useTemplateRef, watch } from 'vue';

	const props = withDefaults(
		defineProps<{
			scrollElement: HTMLElement | null | undefined;
			items?: readonly T[];
			groups?: ReadonlyMap<string, readonly T[]>;
			itemKey: (keyof T & string) | ((item: T) => string | number);
			minWidth: number;
			maxColumns?: number;
			gap?: number;
			query?: string;
			resetKey?: string;
			ungrouped?: string;
			formatCount?: (count: number) => string;
			keepOpen?: readonly string[];
		}>(),
		{ gap: 12 },
	);

	defineSlots<{ item(props: { item: T }): unknown }>();

	const grid = useTemplateRef<HTMLElement>('grid');
	const collapsed = reactive(new Set<string>());
	const searchCollapsed = reactive(new Set<string>());
	const activeCollapsed = computed(() => (props.query ? searchCollapsed : collapsed));
	const columns = ref(0);
	const margin = ref(0);
	const sampleHeight = ref(0);
	const focusedKey = ref<string>();

	function itemId(item: T) {
		return typeof props.itemKey === 'function' ? props.itemKey(item) : String(item[props.itemKey]);
	}

	function toggle(group: string) {
		const set = activeCollapsed.value;
		if (set.has(group)) set.delete(group);
		else set.add(group);
	}

	watch(
		() => props.query,
		() => searchCollapsed.clear(),
	);
	watch([() => props.query, () => props.resetKey], () => {
		if (props.scrollElement) props.scrollElement.scrollTop = 0;
	});

	type Row = { key: string; group: string; items: readonly T[]; start: number; open: boolean; locked: boolean };

	const rows = computed(() => {
		const result: Row[] = [];
		const width = columns.value;
		if (!width) return result;

		function append(group: string, items: readonly T[]) {
			if (props.groups) {
				const locked = props.keepOpen?.includes(group) ?? false;
				const open = locked || !activeCollapsed.value.has(group);
				result.push({ key: JSON.stringify([group]), group, items, start: -1, open, locked });
				if (!open) return;
			}
			for (let start = 0; start < items.length; start += width) {
				const key = JSON.stringify([group, itemId(items[start])]);
				result.push({ key, group, items, start, open: true, locked: false });
			}
		}

		if (props.groups) props.groups.forEach((items, group) => append(group, items));
		else if (props.items) append('', props.items);
		return result;
	});

	const pinned = computed(() =>
		focusedKey.value === undefined ? -1 : rows.value.findIndex((row) => row.key === focusedKey.value),
	);
	const virtualizer = useVirtualizer<HTMLElement, HTMLElement>(
		computed(() => {
			const data = rows.value;
			const focused = pinned.value;
			const height = sampleHeight.value || 72;
			const gap = props.gap;
			return {
				getScrollElement: () => props.scrollElement ?? null,

				count: data.length,
				scrollMargin: margin.value,
				overscan: 3,

				getItemKey: (index: number) => data[index].key,

				estimateSize(index: number) {
					const row = data[index];
					if (row.start < 0) return 32 + (index ? 18 : 0) + (row.open ? 8 : 0);
					return height + (row.start ? gap : 0);
				},

				rangeExtractor(range) {
					const visible = defaultRangeExtractor(range);
					if (focused < 0 || (focused > visible[0] && focused < visible[visible.length - 1])) return visible;
					// Keep Tab and Shift+Tab targets mounted even when the pointer scrolls away.
					return [...new Set([...visible, focused - 1, focused, focused + 1])]
						.filter((index) => index >= 0 && index < range.count)
						.sort((a, b) => a - b);
				},
			};
		}),
	);

	const visibleRows = computed(() =>
		virtualizer.value.getVirtualItems().map(({ index, start }) => ({
			index,
			top: start - margin.value,
			row: rows.value[index],
		})),
	);

	// Measure after Vue has applied the parent column count and updated all slot content.
	function measure(element: HTMLElement) {
		const card = element.firstElementChild;
		if (!sampleHeight.value && element.hasAttribute('data-cards') && card instanceof HTMLElement)
			sampleHeight.value = card.offsetHeight;
		virtualizer.value.measureElement(element);
	}

	const vMeasure = {
		mounted: measure,
		updated: measure,

		unmounted: () => virtualizer.value.measureElement(null),
	};

	function onFocusOut(event: FocusEvent) {
		if (event.relatedTarget instanceof Node && grid.value?.contains(event.relatedTarget)) return;
		// Reflow can blur the old node while its replacement is still being mounted.
		void nextTick(() => {
			const el = grid.value;
			if (el && !el.contains(el.ownerDocument.activeElement)) focusedKey.value = undefined;
		});
	}

	// Offset within the caller's scroll area, independent of window opening transforms.
	function layoutTop(element: HTMLElement) {
		let offset = 0;
		for (let node: HTMLElement | null = element; node; node = node.offsetParent as HTMLElement | null)
			offset += node.offsetTop;
		return offset;
	}

	// Moving a card to another row recreates its slot. Retain the same control
	// without depending on the card's component type, labels or button classes.
	function rememberFocus(el: HTMLElement) {
		const row = rows.value[pinned.value];
		const target = el.ownerDocument.activeElement;
		if (!row || row.start < 0 || !(target instanceof HTMLElement) || !el.contains(target)) return;
		const path: number[] = [];
		let node: HTMLElement = target;
		while (node.parentElement && node.parentElement !== el) {
			const parent: HTMLElement = node.parentElement;
			path.unshift(Array.prototype.indexOf.call(parent.children, node));
			node = parent;
		}
		if (!path.length) return;
		return { group: row.group, index: row.start + path[0], path };
	}

	function rowIndex(group: string, index: number) {
		const start = index < 0 ? -1 : Math.floor(index / columns.value) * columns.value;
		return rows.value.findIndex((row) => row.group === group && row.start === start);
	}

	let viewportHeight = 0;

	function resize() {
		const el = grid.value;
		const viewport = props.scrollElement;
		if (!el || !viewport || !el.clientWidth) return;
		const width = parseFloat(getComputedStyle(el).width);
		const fit = Math.floor((width + props.gap) / (Math.max(1, props.minWidth) + props.gap));
		const count = Math.max(1, Math.min(props.maxColumns ?? Infinity, fit));
		const atEnd =
			viewport.scrollTop > 0 &&
			viewport.scrollHeight - viewport.scrollTop <= Math.max(viewport.clientHeight, viewportHeight) + 1;
		viewportHeight = viewport.clientHeight;
		margin.value = layoutTop(el) - layoutTop(viewport) - viewport.clientTop;
		if (count === columns.value) return;
		const focus = rememberFocus(el);
		const current = virtualizer.value.getVirtualItemForOffset(viewport.scrollTop);
		const anchor = current && rows.value[current.index];
		columns.value = count;
		sampleHeight.value = 0;
		virtualizer.value.measure();
		const focusRow = focus ? rowIndex(focus.group, focus.index) : -1;
		if (focusRow >= 0) focusedKey.value = rows.value[focusRow].key;
		if (!focus && !viewport.scrollTop) return;
		void nextTick(() => {
			if (atEnd) viewport.scrollTop = viewport.scrollHeight;
			else if (anchor && viewport.scrollTop) {
				const index = rowIndex(anchor.group, anchor.start);
				if (index >= 0) virtualizer.value.scrollToIndex(index, { align: 'start' });
			}
			if (focus && el.ownerDocument.activeElement === el.ownerDocument.body) {
				let target: Element | undefined = el.querySelector(`:scope > [data-index="${focusRow}"]`) ?? undefined;
				focus.path[0] = focus.index % count;
				for (const child of focus.path) target = target?.children[child];
				if (target instanceof HTMLElement) target.focus({ preventScroll: true });
			}
		});
	}

	useResizeObserver(() => [grid.value, grid.value?.parentElement, props.scrollElement], resize);
	watch(() => [props.minWidth, props.maxColumns, props.gap], resize, { flush: 'post' });
</script>

<template>
	<div
		ref="grid"
		class="virtual-grid"
		data-ui="virtual-grid"
		:style="{ height: virtualizer.getTotalSize() + 'px', '--grid-columns': columns, '--grid-gap': gap + 'px' }"
		@focusout="onFocusOut"
	>
		<div
			v-for="{ row, index, top } in visibleRows"
			:key="row.key"
			v-measure
			:data-index="index"
			class="virtual-row"
			:style="{ top: top + 'px' }"
			@focusin="focusedKey = row.key"
			:data-cards="row.start >= 0 || undefined"
			:class="{
				'next-group': row.start < 0 && index,
				'next-row': row.start > 0,
				'open-heading': row.start < 0 && row.open,
			}"
		>
			<button
				v-if="row.start < 0"
				type="button"
				class="group-heading"
				:aria-expanded="row.open"
				:disabled="row.locked"
				@click="toggle(row.group)"
			>
				<span class="group-label" :title="row.group || ungrouped">{{ row.group || ungrouped }}</span>
				<span class="group-meta">
					<span class="ui-count">{{ formatCount?.(row.items.length) ?? row.items.length }}</span>
					<ChevronDown class="group-chevron" :size="15" aria-hidden="true" />
				</span>
			</button>
			<template v-else>
				<template v-for="item in row.items.slice(row.start, row.start + columns)" :key="itemId(item)">
					<slot name="item" :item="item" />
				</template>
			</template>
		</div>
	</div>
</template>

<style scoped>
	.virtual-grid {
		position: relative;
		min-width: 0;
		overflow-anchor: none;
	}
	.virtual-row {
		position: absolute;
		inset-inline: 0;
	}
	.virtual-row[data-cards] {
		display: grid;
		grid-template-columns: repeat(var(--grid-columns), minmax(0, 1fr));
		column-gap: var(--grid-gap);
	}
	.next-row {
		padding-top: var(--grid-gap);
	}
	.next-group {
		padding-top: 18px;
	}
	.open-heading {
		padding-bottom: 8px;
	}
	.group-heading {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		width: 100%;
		min-height: 32px;
		padding: 4px 10px;
		border: 0;
		border-radius: 10px;
		background: transparent;
		color: var(--ui-text);
		font: inherit;
		font-size: 13.5px;
		font-weight: 660;
		letter-spacing: -0.01em;
		text-align: start;
		cursor: pointer;
		transition: background-color var(--ui-motion-duration, 150ms) ease;
	}
	.group-heading:not(:disabled):hover {
		background: color-mix(in srgb, var(--ui-primary) 7%, transparent);
	}
	.group-heading:disabled {
		cursor: default;
	}
	.group-heading:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
	}
	.group-label {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.group-meta {
		display: inline-flex;
		flex: none;
		align-items: center;
		gap: 6px;
		margin-inline-start: auto;
	}
	.group-chevron {
		flex: none;
		color: var(--ui-muted);
		transition: transform var(--ui-motion-duration, 160ms) ease;
	}
	.group-heading[aria-expanded='false'] .group-chevron {
		transform: rotate(-90deg);
	}
	@container (max-width: 480px) {
		.next-group {
			padding-top: 14px;
		}
	}
</style>
