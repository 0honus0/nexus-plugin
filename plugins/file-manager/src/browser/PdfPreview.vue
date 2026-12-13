<script setup lang="ts">
	import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue';
	import { useEventListener, useResizeObserver } from '@vueuse/core';
	import { useI18n } from 'vue-i18n';
	import { ChevronLeft, ChevronRight, ListTree, Maximize, Minus, Plus, Search, X, ZoomIn } from '@lucide/vue';
	import { UiButton, UiDropdownMenu, UiInput, UiLoadingTiles } from 'nexus-terminal/browser/ui';
	import {
		AnnotationEditorType,
		AnnotationMode,
		getDocument,
		GlobalWorkerOptions,
		TouchManager,
		type PDFDocumentLoadingTask,
		type PDFDocumentProxy,
	} from 'pdfjs-dist';
	import {
		EventBus,
		FindState,
		LinkTarget,
		PDFFindController,
		PDFLinkService,
		PDFViewer,
	} from 'pdfjs-dist/web/pdf_viewer.mjs';
	import { localized } from '../../../../shared/browser/i18n/messages.js';
	import { messages } from './messages.js';
	import PreviewSearchBar from './PreviewSearchBar.vue';

	type Destination = string | unknown[];
	type OutlineEntry = { title: string; dest: Destination | null; url: string | null; items: OutlineEntry[] };
	type OutlineRow = { title: string; dest: Destination | null; url: string | null; level: number; page?: number };
	type MatchesCount = { current: number; total: number };

	const props = defineProps<{ bytes: ArrayBuffer; signal: AbortSignal; visible: boolean; focused: boolean }>();
	const emit = defineEmits<{ failed: [] }>();
	const position = defineModel<{ page: number; scale: string; outline: boolean }>('position', { required: true });
	const { locale } = useI18n({ useScope: 'global' });
	const copy = computed(() => localized(messages, locale.value));
	const labels = computed(() => copy.value.pdf);
	const root = ref<HTMLElement>();
	const scroller = ref<HTMLDivElement>();
	const pageViews = ref<HTMLDivElement>();
	const searchBar = ref<InstanceType<typeof PreviewSearchBar>>();
	const page = ref(position.value.page);
	const pageInput = ref(String(page.value));
	const pageCount = ref(0);
	const scale = ref(1);
	const narrow = ref(false);
	const drawer = ref(false);
	const outline = shallowRef<OutlineRow[]>([]);
	const outlineOpen = computed(
		() => outline.value.length > 0 && (narrow.value ? drawer.value : position.value.outline),
	);
	const activeOutline = computed(() => {
		let active: OutlineRow | undefined;
		for (const row of outline.value) {
			if (row.page && row.page <= page.value && (!active?.page || row.page >= active.page)) active = row;
		}
		return active;
	});
	const searchButton = ref<InstanceType<typeof UiButton>>();
	const searchOpen = ref(false);
	const query = ref('');
	const matches = ref<MatchesCount>({ current: 0, total: 0 });
	const searching = ref(false);
	const zoomActions = computed(() => [
		{ id: 'out', icon: Minus, label: copy.value.zoomOut, disabled: scale.value <= 0.1 },
		{ id: 'in', icon: Plus, label: copy.value.zoomIn, disabled: scale.value >= 4 },
		{ id: 'actual', icon: ZoomIn, label: copy.value.actualSize, disabled: position.value.scale === '1' },
		{ id: 'width', icon: Maximize, label: labels.value.fitWidth, disabled: position.value.scale === 'page-width' },
	]);
	const assets = new URL(/* @vite-ignore */ 'pdf-assets/', import.meta.url);
	const stylesheet = new URL('pdf_viewer.css', assets).href;
	const lifetime = new AbortController();
	const signal = AbortSignal.any([lifetime.signal, props.signal]);
	const eventBus = new EventBus();
	const links = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK, ignoreDestinationZoom: true });
	const find = new PDFFindController({ eventBus, linkService: links });
	let viewer: PDFViewer | undefined;
	let task: PDFDocumentLoadingTask | undefined;
	let initialized = false;
	let navigation = 0;
	watch(page, (value) => {
		pageInput.value = String(value);
	});

	async function load() {
		const container = scroller.value;
		const content = pageViews.value;
		if (!container || !content || signal.aborted) return;
		try {
			const options = {
				container,
				viewer: content,
				eventBus,
				linkService: links,
				findController: find,
				abortSignal: signal,
				annotationMode: AnnotationMode.ENABLE,
				annotationEditorMode: AnnotationEditorType.DISABLE,
				imageResourcesPath: new URL('images/', assets).href,
				maxCanvasPixels: 2_097_152,
			};
			viewer = new PDFViewer(options);
			links.setViewer(viewer);
			new TouchManager({
				container,
				signal,

				isPinchingDisabled: () => !initialized,

				onPinching: (origin: number[], previous: number, distance: number, x: number, y: number) => {
					setScale((scale.value * distance) / previous, origin, [x, y]);
				},

				onPanning: (x: number, y: number) => {
					const { scaleX, scaleY } = scrollGeometry(container);
					viewer?.panBy(x * scaleX, y * scaleY);
				},
			});
			GlobalWorkerOptions.workerSrc = new URL(/* @vite-ignore */ 'pdf.wasm.worker.mjs', import.meta.url).href;
			task = getDocument({
				data: new Uint8Array(props.bytes),
				cMapUrl: new URL('cmaps/', assets).href,
				standardFontDataUrl: new URL('standard_fonts/', assets).href,
				wasmUrl: new URL('wasm/', assets).href,
				// The worker has no network access. PDF.js requests bundled resources from the page.
				useWorkerFetch: false,
			});
			const pdf = await task.promise;
			if (signal.aborted) return;
			links.setDocument(pdf);
			viewer.setDocument(pdf);
			void Promise.resolve(viewer.pagesPromise).catch(fail);
			void loadOutline(pdf);
		} catch {
			fail();
		}
	}

	function fail() {
		if (!signal.aborted) emit('failed');
	}

	function dispose() {
		viewer?.setDocument(null);
		viewer = undefined;
		links.setDocument(null);
		void task?.destroy().catch(() => undefined);
		task = undefined;
	}

	signal.addEventListener('abort', dispose, { once: true });
	onScopeDispose(() => lifetime.abort());

	eventBus.on(
		'pagesinit',
		() => {
			if (!viewer || signal.aborted) return;
			const saved = position.value;
			pageCount.value = viewer.pagesCount;
			page.value = Math.min(saved.page, viewer.pagesCount);
			viewer.currentScaleValue = saved.scale;
			if (page.value === 1) initialized = true;
			else
				void jumpToPage(page.value).finally(() => {
					initialized = !signal.aborted;
				});
		},
		{ signal },
	);

	function syncPage(pageNumber: number) {
		if (!initialized || !props.visible || !scroller.value?.clientWidth) return;
		page.value = pageNumber;
		pageInput.value = String(pageNumber);
		if (position.value.page !== pageNumber) position.value = { ...position.value, page: pageNumber };
	}

	eventBus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => syncPage(pageNumber), { signal });

	eventBus.on(
		'scalechanging',
		({ scale: value }: { scale: number }) => {
			if (!scroller.value?.clientWidth || !Number.isFinite(value) || value <= 0) return;
			scale.value = value;
			if (viewer?.currentScaleValue) position.value = { ...position.value, scale: viewer.currentScaleValue };
		},
		{ signal },
	);

	useResizeObserver(root, ([entry]) => {
		if (!props.visible || !entry?.contentRect.width) return;
		narrow.value = entry.contentRect.width < 640;
		if (!narrow.value) drawer.value = false;
	});

	useResizeObserver(scroller, ([entry]) => {
		if (!props.visible || !entry?.contentRect.width) return;
		if (viewer && position.value.scale === 'page-width') viewer.currentScaleValue = 'page-width';
	});

	watch(
		() => props.visible,
		async (visible) => {
			if (!visible) {
				drawer.value = false;
				return;
			}
			await nextTick();
			if (signal.aborted || !props.visible || !viewer || !scroller.value?.clientWidth) return;
			viewer.currentScaleValue = position.value.scale;
			viewer.update();
			syncPage(viewer.currentPageNumber);
		},
	);

	async function jumpToPage(target: number) {
		const currentViewer = viewer;
		const token = ++navigation;
		if (!currentViewer) return;
		try {
			await currentViewer.pagesPromise;
			if (signal.aborted || token !== navigation) return;
			page.value = Math.max(1, Math.min(Math.round(target), pageCount.value));
			currentViewer.scrollPageIntoView({ pageNumber: page.value });
			position.value = { ...position.value, page: page.value };
		} catch {
			fail();
		}
	}

	function pageEntered(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const value = input.valueAsNumber;
		pageInput.value = String(page.value);
		if (Number.isFinite(value)) void jumpToPage(value);
	}

	function pageKeydown(event: KeyboardEvent) {
		if (event.key === 'Enter') (event.currentTarget as HTMLInputElement).blur();
	}

	function navigatePages(event: KeyboardEvent) {
		if (event.target !== scroller.value || !['PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) return;
		event.preventDefault();
		const target = { PageUp: page.value - 1, PageDown: page.value + 1, Home: 1, End: pageCount.value };
		void jumpToPage(target[event.key as keyof typeof target]);
	}

	async function loadOutline(pdf: PDFDocumentProxy) {
		try {
			const entries: OutlineEntry[] | null = await pdf.getOutline();
			if (signal.aborted || !entries) return;
			const rows: OutlineRow[] = [];
			const pending = [{ items: entries[Symbol.iterator](), level: 0 }];
			while (pending.length) {
				const branch = pending.at(-1)!;
				const item = branch.items.next();
				if (item.done) pending.pop();
				else {
					const { title, dest, url, items } = item.value;
					rows.push({ title, dest, url, level: branch.level });
					if (items.length) pending.push({ items: items[Symbol.iterator](), level: branch.level + 1 });
				}
			}
			outline.value = rows;
			const queue = rows.values();
			await Promise.all(
				Array.from({ length: Math.min(rows.length, 4) }, async () => {
					for (const row of queue) {
						if (signal.aborted) return;
						try {
							const dest = typeof row.dest === 'string' ? await pdf.getDestination(row.dest) : row.dest;
							const anchor = dest?.[0];
							if (typeof anchor === 'number') row.page = anchor + 1;
							else if (
								anchor &&
								typeof anchor === 'object' &&
								'num' in anchor &&
								'gen' in anchor &&
								typeof anchor.num === 'number' &&
								typeof anchor.gen === 'number'
							) {
								row.page = (await pdf.getPageIndex({ num: anchor.num, gen: anchor.gen })) + 1;
							}
						} catch {
							// A malformed destination does not prevent using other bookmarks.
						}
					}
				}),
			);
			if (!signal.aborted) outline.value = [...rows];
		} catch {
			// A PDF that cannot provide bookmarks can still render its pages.
		}
	}

	async function goToOutline(row: OutlineRow) {
		const token = ++navigation;
		if (!row.dest || !viewer) return;
		drawer.value = false;
		try {
			await viewer.pagesPromise;
			if (!signal.aborted && token === navigation) await links.goToDestination(row.dest);
		} catch {
			if (!signal.aborted && token === navigation && row.page) void jumpToPage(row.page);
		}
	}

	function toggleOutline() {
		if (narrow.value) drawer.value = !drawer.value;
		else position.value = { ...position.value, outline: !position.value.outline };
	}

	function scrollGeometry(container: HTMLElement) {
		const { left, top, width, height } = container.getBoundingClientRect();
		return {
			left,
			top,
			scaleX: width ? container.offsetWidth / width : 1,
			scaleY: height ? container.offsetHeight / height : 1,
		};
	}

	function setScale(value: number, origin?: number[], pan?: number[]) {
		if (!viewer || !pageCount.value) return;
		if (origin) {
			// PDF.js subtracts layout offsets before updating the scroll position.
			const { left, top, scaleX, scaleY } = scrollGeometry(viewer.container);
			const [offsetTop, offsetLeft] = viewer.containerTopLeft;
			origin = [offsetLeft + (origin[0] - left) * scaleX, offsetTop + (origin[1] - top) * scaleY];
			if (pan) pan = [pan[0] * scaleX, pan[1] * scaleY];
		}
		const target = Math.max(0.1, Math.min(4, value));
		viewer.updateScale({
			scaleFactor: target / viewer.currentScale,
			origin,
			pan,
			drawingDelay: origin ? 150 : undefined,
		});
	}

	function zoomAction(action: string) {
		if (!viewer) return;
		if (action === 'width') viewer.currentScaleValue = 'page-width';
		else setScale(action === 'actual' ? 1 : scale.value * (action === 'in' ? 1.2 : 1 / 1.2));
	}

	useEventListener(
		scroller,
		'wheel',
		(event) => {
			if (!event.ctrlKey || !pageCount.value) return;
			event.preventDefault();
			setScale(scale.value * Math.exp(-Math.max(-60, Math.min(60, event.deltaY)) / 180), [
				event.clientX,
				event.clientY,
			]);
		},
		{ passive: false },
	);

	function dispatchFind(direction?: 1 | -1) {
		if (!query.value.trim()) {
			eventBus.dispatch('findbarclose', { source: root.value });
			return;
		}
		eventBus.dispatch('find', {
			source: root.value,
			type: direction ? 'again' : '',
			query: query.value.trim(),
			caseSensitive: false,
			entireWord: false,
			highlightAll: true,
			findPrevious: direction === -1,
			matchDiacritics: false,
		});
	}

	watch(query, () => {
		matches.value = { current: 0, total: 0 };
		searching.value = false;
		dispatchFind();
	});

	eventBus.on(
		'updatefindmatchescount',
		({ matchesCount }: { matchesCount: MatchesCount }) => {
			if (searchOpen.value && query.value.trim()) matches.value = matchesCount;
		},
		{ signal },
	);

	eventBus.on(
		'updatefindcontrolstate',
		({ state, matchesCount, rawQuery }: { state: number; matchesCount: MatchesCount; rawQuery: string }) => {
			if (!searchOpen.value || !query.value.trim() || rawQuery !== query.value.trim()) return;
			searching.value = state === FindState.PENDING;
			if (!searching.value) matches.value = matchesCount;
		},
		{ signal },
	);

	async function openSearch() {
		if (!pageCount.value) return;
		searchOpen.value = true;
		await nextTick();
		searchBar.value?.focus();
	}

	function closeSearch() {
		searchOpen.value = false;
		query.value = '';
		searchButton.value?.$el?.focus({ preventScroll: true });
	}

	useEventListener(window, 'keydown', (event) => {
		if (!props.focused || !props.visible || event.defaultPrevented || event.isComposing) return;
		if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f' && pageCount.value) {
			event.preventDefault();
			void openSearch();
		} else if (event.key === 'Escape' && drawer.value && !searchOpen.value) {
			event.preventDefault();
			drawer.value = false;
		}
	});

	onMounted(() => {
		if (root.value) narrow.value = root.value.clientWidth < 640;
	});
</script>

<template>
	<section ref="root" class="pdf-preview" :data-narrow="narrow || undefined" :aria-busy="!pageCount">
		<link rel="stylesheet" :href="stylesheet" @load="load" @error="fail" />
		<div class="pdf-preview__toolbar">
			<UiButton
				appearance="ghost"
				density="compact"
				icon-only
				:aria-label="labels.outline"
				:title="labels.outline"
				:aria-expanded="outlineOpen"
				:disabled="!outline.length"
				@click="toggleOutline"
			>
				<ListTree :size="16" />
			</UiButton>
			<div class="pdf-preview__pagination">
				<UiButton
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="copy.previous"
					:title="copy.previous"
					:disabled="page <= 1 || !pageCount"
					@click="jumpToPage(page - 1)"
				>
					<ChevronLeft :size="16" />
				</UiButton>
				<UiInput
					v-model="pageInput"
					type="number"
					inputmode="numeric"
					min="1"
					:max="pageCount"
					:disabled="!pageCount"
					:aria-label="labels.page"
					@change="pageEntered"
					@keydown="pageKeydown"
				/>
				<span class="pdf-preview__page-count">/ {{ pageCount || '–' }}</span>
				<UiButton
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="copy.next"
					:title="copy.next"
					:disabled="page >= pageCount"
					@click="jumpToPage(page + 1)"
				>
					<ChevronRight :size="16" />
				</UiButton>
			</div>
			<UiDropdownMenu :items="zoomActions" @select="zoomAction">
				<UiButton
					appearance="ghost"
					density="compact"
					:aria-label="copy.zoom + ' · ' + Math.round(scale * 100) + '%'"
					:title="copy.zoom"
					:disabled="!pageCount"
				>
					{{ Math.round(scale * 100) }}%
				</UiButton>
			</UiDropdownMenu>
			<UiButton
				appearance="ghost"
				density="compact"
				icon-only
				ref="searchButton"
				:aria-label="copy.find"
				:title="copy.find"
				:aria-expanded="searchOpen"
				:disabled="!pageCount"
				@click="openSearch"
			>
				<Search :size="16" />
			</UiButton>
		</div>
		<PreviewSearchBar
			v-if="searchOpen"
			ref="searchBar"
			class="pdf-preview__search"
			v-model:query="query"
			:count="matches.total"
			:index="matches.current - 1"
			:busy="searching"
			@navigate="dispatchFind"
			@close="closeSearch"
		/>
		<div class="pdf-preview__body">
			<button
				v-if="narrow && outlineOpen"
				class="pdf-preview__backdrop"
				type="button"
				:aria-label="labels.closeOutline"
				tabindex="-1"
				@click="drawer = false"
			/>
			<aside v-if="outlineOpen" class="pdf-preview__outline" :aria-label="labels.outline">
				<div v-if="narrow" class="pdf-preview__outline-heading">
					<strong>{{ labels.outline }}</strong>
					<UiButton
						appearance="ghost"
						density="compact"
						icon-only
						:aria-label="labels.closeOutline"
						@click="drawer = false"
						><X :size="16"
					/></UiButton>
				</div>
				<ul>
					<li
						v-for="(row, index) in outline"
						:key="index"
						:style="{ '--outline-level': Math.min(row.level, 8) }"
					>
						<button
							v-if="row.dest"
							type="button"
							:aria-current="row === activeOutline ? 'location' : undefined"
							@click="goToOutline(row)"
						>
							{{ row.title }}
						</button>
						<a v-else-if="row.url" :href="row.url" target="_blank" rel="noopener noreferrer">{{
							row.title
						}}</a>
						<span v-else>{{ row.title }}</span>
					</li>
				</ul>
			</aside>
			<div class="pdf-preview__stage">
				<div
					ref="scroller"
					class="pdf-preview__scroller preview-scrollport"
					role="region"
					:aria-label="labels.pages"
					tabindex="0"
					data-ui-selection="text"
					@keydown="navigatePages"
				>
					<div ref="pageViews" class="pdfViewer" />
				</div>
				<UiLoadingTiles v-if="!pageCount" class="pdf-preview__loading" :label="copy.previewStatus.loading" />
			</div>
		</div>
	</section>
</template>

<style scoped>
	.pdf-preview {
		display: flex;
		flex-direction: column;
		min-height: 0;
		min-width: 0;
	}
	.pdf-preview__toolbar,
	.pdf-preview__outline-heading,
	.pdf-preview__pagination {
		display: flex;
		align-items: center;
		min-width: 0;
		gap: 2px;
	}
	.pdf-preview__toolbar {
		justify-content: center;
		padding: 3px 5px;
		border-block-end: 1px solid var(--ui-border);
		background: var(--ui-surface);
	}
	.pdf-preview__pagination > [data-ui='input'] {
		--ui-input-height: 28px;
		--ui-input-font-size: 12px;
		--ui-control-padding-inline: 2px;
		--ui-control-radius: 6px;
		width: 42px;
	}
	.pdf-preview__pagination :deep(input) {
		text-align: center;
	}
	.pdf-preview__page-count {
		color: var(--ui-muted);
		font-size: 12px;
		white-space: nowrap;
	}
	.pdf-preview__search {
		flex: none;
		width: 100%;
		align-self: center;
	}
	.pdf-preview__body {
		position: relative;
		display: flex;
		flex: 1;
		min-height: 0;
		min-width: 0;
	}
	.pdf-preview__stage {
		position: relative;
		flex: 1;
		min-width: 0;
		background: color-mix(in srgb, var(--ui-text) 6%, var(--ui-surface));
	}
	.pdf-preview__scroller {
		position: absolute;
		inset: 0;
		overflow: auto;
		overscroll-behavior: contain;
		touch-action: pan-x pan-y;
	}
	.pdf-preview__scroller > .pdfViewer {
		width: max-content;
		min-width: 100%;
		padding-top: 6px;
	}
	.pdf-preview__loading {
		position: absolute;
		inset: 0;
		display: grid;
		place-items: center;
		align-content: center;
		pointer-events: none;
	}
	.pdf-preview__outline {
		width: clamp(160px, 24%, 240px);
		flex: none;
		overflow: auto;
		overscroll-behavior: contain;
		border-inline-end: 1px solid var(--ui-border);
		background: var(--ui-surface);
		color: var(--ui-text);
	}
	.pdf-preview__outline ul {
		margin: 0;
		padding: 5px;
		list-style: none;
	}
	.pdf-preview__outline li > :is(button, a, span) {
		display: block;
		width: 100%;
		padding: 6px 8px;
		padding-inline-start: calc(8px + 8px * var(--outline-level, 0));
		border: 0;
		border-radius: 6px;
		background: transparent;
		color: inherit;
		font: inherit;
		font-size: 13px;
		line-height: 1.45;
		text-align: start;
		overflow-wrap: anywhere;
	}
	.pdf-preview__outline li > :is(button, a) {
		cursor: pointer;
	}
	.pdf-preview__outline li > :is(button, a):hover,
	.pdf-preview__outline li > [aria-current] {
		background: color-mix(in srgb, var(--ui-primary) 15%, var(--ui-surface));
	}
	.pdf-preview[data-narrow] .pdf-preview__outline {
		position: absolute;
		inset: 0 auto 0 0;
		z-index: 2;
		width: min(82%, 270px);
	}
	.pdf-preview__outline-heading {
		position: sticky;
		inset-block-start: 0;
		justify-content: space-between;
		padding: 5px 8px;
		border-block-end: 1px solid var(--ui-border);
		background: var(--ui-surface);
		font-size: 13px;
	}
	.pdf-preview__backdrop {
		position: absolute;
		inset: 0;
		z-index: 1;
		border: 0;
		background: rgb(0 0 0 / 38%);
	}
</style>
