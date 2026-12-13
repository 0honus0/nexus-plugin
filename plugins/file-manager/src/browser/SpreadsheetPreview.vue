<script setup lang="ts">
	import { ChevronLeft, ChevronRight, Search, Settings2, Table2 } from '@lucide/vue';
	import { useEventListener, useStorage } from '@vueuse/core';
	import { computed, nextTick, onScopeDispose, shallowRef, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		UiButton,
		UiDialog,
		UiEmptyState,
		UiField,
		UiInput,
		UiLoadingTiles,
		UiSelect,
	} from 'nexus-terminal/browser/ui';
	import SpreadsheetWorker from './spreadsheet-preview.worker?worker';
	import { localized } from '../../../../shared/browser/i18n/messages.js';
	import { messages } from './messages.js';
	import PreviewSearchBar from './PreviewSearchBar.vue';
	import {
		spreadsheetColumns,
		spreadsheetDefaultLimits,
		spreadsheetMaximumColumns,
		type SpreadsheetLimits,
		type SpreadsheetLocation,
		type SpreadsheetMatch,
		type SpreadsheetPage,
		type SpreadsheetRequest,
		type SpreadsheetResponse,
		type SpreadsheetSource,
	} from './spreadsheet-preview.js';

	const props = defineProps<{ source: SpreadsheetSource; focused: boolean }>();
	const location = defineModel<SpreadsheetLocation>('location', { required: true });
	const emit = defineEmits<{ failed: [reason: 'failed' | 'tooLarge'] }>();
	const { locale } = useI18n({ useScope: 'global' });
	const copy = computed(() => localized(messages, locale.value));
	const sheets = shallowRef<string[]>([]);
	const page = shallowRef<SpreadsheetPage>();
	const viewport = ref<HTMLElement>();
	const pending = ref(true);
	const searchOpen = ref(false);
	const searchBar = ref<InstanceType<typeof PreviewSearchBar>>();
	const searchButton = ref<InstanceType<typeof UiButton>>();
	const query = ref('');
	const matches = shallowRef<SpreadsheetMatch[]>([]);
	const index = ref(-1);
	const busy = ref(false);
	const searchFailed = ref(false);
	const truncated = ref(false);
	const settingsOpen = ref(false);
	const settingsError = ref(false);
	const rowsField = ref('');
	const columnsField = ref('');
	const storedLimits = useStorage<SpreadsheetLimits>('nexus.file-manager.spreadsheet', spreadsheetDefaultLimits);
	const limits = computed(() => {
		const stored = storedLimits.value;
		return stored && validLimits(stored) ? stored : spreadsheetDefaultLimits;
	});
	const ready = computed(() => page.value !== undefined);
	const options = computed(() => sheets.value.map((name) => ({ value: name, label: name })));
	const rowPages = computed(() => Math.ceil((page.value?.totalRows ?? 0) / limits.value.rows));
	const visibleColumns = computed(() => Math.min(page.value?.totalColumns ?? 0, limits.value.maxColumns));
	const columnPages = computed(() => Math.ceil(visibleColumns.value / spreadsheetColumns));
	const gridWidth = computed(
		() => (page.value?.columns.reduce((width, column) => width + column.width, 46) ?? 0) + 'px',
	);
	const activeMatch = computed(() => matches.value[index.value]);
	const sheetMatches = computed(
		() =>
			new Set(
				matches.value
					.filter((match) => match.sheet === location.value.sheet)
					.map(({ row, column }) => row + ':' + column),
			),
	);

	let worker: Worker | undefined;
	let pageId = 0;
	let searchId = 0;
	let revealOnPage = false;

	function validLimits({ rows, maxColumns }: SpreadsheetLimits) {
		return (
			Number.isInteger(rows) &&
			rows >= 10 &&
			rows <= 2000 &&
			Number.isInteger(maxColumns) &&
			maxColumns >= 5 &&
			maxColumns <= spreadsheetMaximumColumns
		);
	}

	function startWorker(source: SpreadsheetSource) {
		worker?.terminate();
		revealOnPage = false;
		pending.value = true;
		page.value = undefined;
		try {
			const instance = new SpreadsheetWorker();
			worker = instance;
			instance.onmessage = ({ data }: MessageEvent<SpreadsheetResponse>) => {
				if (worker === instance) onResponse(data);
			};
			instance.onerror = (event) => {
				event.preventDefault();
				if (worker === instance) emit('failed', 'failed');
			};
			instance.onmessageerror = () => {
				if (worker === instance) emit('failed', 'failed');
			};
			const request: SpreadsheetRequest = {
				kind: 'open',
				id: ++pageId,
				source,
				location: { ...location.value },
				limits: { ...limits.value },
			};
			instance.postMessage(request, 'bytes' in source ? [source.bytes] : []);
		} catch {
			emit('failed', 'failed');
		}
	}

	function onResponse(data: SpreadsheetResponse) {
		if (data.kind === 'search' || data.kind === 'searchFailed') {
			if (data.id !== searchId) return;
			busy.value = false;
			searchFailed.value = data.kind === 'searchFailed';
			if (data.kind === 'search') {
				matches.value = data.matches;
				truncated.value = data.truncated;
				if (data.matches.length) navigate(1);
			}
			return;
		}
		if (data.id !== pageId) return;
		if (data.kind === 'opened') sheets.value = data.sheets;
		if ('page' in data) {
			page.value = data.page;
			pending.value = false;
			const { rowOffset, columnOffset } = page.value;
			location.value = { sheet: data.sheet, rowOffset, columnOffset };
			viewport.value?.scrollTo(0, 0);
			if (revealOnPage) {
				revealOnPage = false;
				void revealMatch();
			}
		} else if (data.kind === 'failed' || data.kind === 'tooLarge') emit('failed', data.kind);
	}

	function requestPage(
		rowOffset: number,
		columnOffset: number,
		sheet = location.value.sheet,
		searchNavigation = false,
	) {
		revealOnPage = searchNavigation;
		pending.value = true;
		const request: SpreadsheetRequest = {
			kind: 'page',
			id: ++pageId,
			location: { sheet, rowOffset, columnOffset },
			limits: { ...limits.value },
		};
		worker?.postMessage(request);
	}

	function selectSheet(name: unknown) {
		if (typeof name !== 'string' || name === location.value.sheet || !sheets.value.includes(name)) return;
		requestPage(0, 0, name);
	}

	function turnPage(direction: 1 | -1) {
		if (!page.value || pending.value) return;
		const offset = page.value.rowOffset + direction * limits.value.rows;
		if (offset >= 0 && offset < page.value.totalRows) requestPage(offset, page.value.columnOffset);
	}

	function gridKeydown(event: KeyboardEvent) {
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		if (event.key === 'PageUp' || event.key === 'PageDown') {
			event.preventDefault();
			turnPage(event.key === 'PageDown' ? 1 : -1);
		}
	}

	function openSearch() {
		searchOpen.value = true;
		searchBar.value?.focus();
	}

	function closeSearch() {
		searchOpen.value = false;
		query.value = '';
		void nextTick(() => {
			const button = searchButton.value?.$el as HTMLElement | undefined;
			button?.focus({ preventScroll: true });
		});
	}

	useEventListener(
		window,
		'keydown',
		(event) => {
			if (!props.focused || !ready.value || settingsOpen.value || event.defaultPrevented || event.isComposing)
				return;
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
				event.preventDefault();
				event.stopPropagation();
				openSearch();
			}
		},
		{ capture: true },
	);

	watch([query, ready, () => limits.value.maxColumns], ([value, loaded, maxColumns], _, onCleanup) => {
		const id = ++searchId;
		worker?.postMessage({ kind: 'cancelSearch' } satisfies SpreadsheetRequest);
		matches.value = [];
		index.value = -1;
		if (pending.value && revealOnPage) {
			pageId++;
			pending.value = false;
		}
		revealOnPage = false;
		truncated.value = false;
		searchFailed.value = false;
		const term = value.trim();
		busy.value = !!(term && loaded);
		if (!term || !loaded) return;
		const timer = setTimeout(() => {
			const request: SpreadsheetRequest = { kind: 'search', id, query: term, maxColumns };
			worker?.postMessage(request);
		}, 100);
		onCleanup(() => clearTimeout(timer));
	});

	function navigate(direction: 1 | -1) {
		const count = matches.value.length;
		if (!count) return;
		index.value = (index.value + direction + count) % count;
		const { sheet, row, column } = matches.value[index.value];
		const rowOffset = Math.floor(row / limits.value.rows) * limits.value.rows;
		const columnOffset = Math.floor(column / spreadsheetColumns) * spreadsheetColumns;
		const current = location.value;
		if (
			!pending.value &&
			sheet === current.sheet &&
			rowOffset === current.rowOffset &&
			columnOffset === current.columnOffset
		) {
			void revealMatch();
		} else {
			requestPage(rowOffset, columnOffset, sheet, true);
		}
	}

	async function revealMatch() {
		const match = activeMatch.value;
		if (!match || !props.focused || pending.value || match.sheet !== location.value.sheet) return;
		await nextTick();
		if (match !== activeMatch.value || !props.focused || pending.value) return;
		viewport.value?.querySelector('[data-active-match]')?.scrollIntoView({ block: 'center', inline: 'center' });
	}

	function cellState(row: number, column: number) {
		return sheetMatches.value.has(row + ':' + column) || undefined;
	}

	function cellActive(row: number, column: number) {
		const match = activeMatch.value;
		return (match?.sheet === location.value.sheet && match.row === row && match.column === column) || undefined;
	}

	function openSettings() {
		rowsField.value = String(limits.value.rows);
		columnsField.value = String(limits.value.maxColumns);
		settingsError.value = false;
		settingsOpen.value = true;
	}

	function saveSettings() {
		const next = { rows: Number(rowsField.value), maxColumns: Number(columnsField.value) };
		if (!validLimits(next)) {
			settingsError.value = true;
			return;
		}
		storedLimits.value = next;
		settingsOpen.value = false;
	}

	watch(limits, (next, previous) => {
		if (ready.value && (next.rows !== previous.rows || next.maxColumns !== previous.maxColumns))
			requestPage(location.value.rowOffset, location.value.columnOffset);
	});
	watch(
		() => props.focused,
		(focused) => {
			if (focused) void revealMatch();
		},
	);
	watch(() => props.source, startWorker, { immediate: true });
	onScopeDispose(() => worker?.terminate());
</script>

<template>
	<div v-if="page" class="spreadsheet-preview">
		<div class="spreadsheet-preview__tools">
			<div class="spreadsheet-preview__sheets">
				<Table2 :size="16" aria-hidden="true" />
				<UiSelect
					v-if="sheets.length > 1"
					:model-value="location.sheet"
					:options="options"
					:aria-label="copy.office.worksheet"
					:disabled="pending"
					density="compact"
					@update:model-value="selectSheet"
				/>
				<span v-else :title="location.sheet">{{ location.sheet }}</span>
			</div>
			<div class="spreadsheet-preview__actions">
				<UiButton
					v-if="!searchOpen"
					ref="searchButton"
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="copy.find"
					:title="copy.find"
					@click="openSearch"
					><Search :size="16"
				/></UiButton>
				<UiButton
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="copy.office.settings"
					:title="copy.office.settings"
					@click="openSettings"
					><Settings2 :size="16"
				/></UiButton>
			</div>
			<div v-if="rowPages > 1 || columnPages > 1" class="spreadsheet-preview__pages">
				<div v-if="rowPages > 1" role="group" :aria-label="copy.office.rows">
					<UiButton
						appearance="ghost"
						density="compact"
						icon-only
						:aria-label="copy.previous"
						:disabled="pending || page.rowOffset === 0"
						@click="turnPage(-1)"
						><ChevronLeft :size="16"
					/></UiButton>
					<span
						>{{ copy.office.rows }} {{ page.rowOffset + 1 }}–{{ page.rowOffset + page.rows.length }} /
						{{ page.totalRows }}</span
					>
					<UiButton
						appearance="ghost"
						density="compact"
						icon-only
						:aria-label="copy.next"
						:disabled="pending || page.rowOffset + limits.rows >= page.totalRows"
						@click="turnPage(1)"
						><ChevronRight :size="16"
					/></UiButton>
				</div>
				<div v-if="columnPages > 1" role="group" :aria-label="copy.columns">
					<UiButton
						appearance="ghost"
						density="compact"
						icon-only
						:aria-label="copy.previousColumns"
						:disabled="pending || page.columnOffset === 0"
						@click="requestPage(page.rowOffset, page.columnOffset - spreadsheetColumns)"
						><ChevronLeft :size="16"
					/></UiButton>
					<span>{{ copy.columns }} {{ page.columns[0]?.label }}–{{ page.columns.at(-1)?.label }}</span>
					<UiButton
						appearance="ghost"
						density="compact"
						icon-only
						:aria-label="copy.nextColumns"
						:disabled="pending || page.columnOffset + spreadsheetColumns >= visibleColumns"
						@click="requestPage(page.rowOffset, page.columnOffset + spreadsheetColumns)"
						><ChevronRight :size="16"
					/></UiButton>
				</div>
			</div>
			<PreviewSearchBar
				v-if="searchOpen"
				ref="searchBar"
				v-model:query="query"
				:count="matches.length"
				:index="index"
				:busy="busy"
				:failed="searchFailed"
				:truncated="truncated"
				@navigate="navigate"
				@close="closeSearch"
			/>
		</div>
		<p v-if="page.totalColumns > visibleColumns" class="spreadsheet-preview__limit" role="status">
			{{
				copy.office.columnLimit
					.replace('{shown}', String(visibleColumns))
					.replace('{total}', String(page.totalColumns))
			}}
		</p>
		<div
			v-if="page.rows.length"
			ref="viewport"
			class="spreadsheet-preview__viewport preview-scrollport"
			data-ui-selection="text"
			tabindex="0"
			role="region"
			:aria-label="location.sheet"
			:aria-busy="pending || undefined"
			@keydown="gridKeydown"
		>
			<table class="spreadsheet-preview__grid" :style="{ width: gridWidth }">
				<colgroup>
					<col style="width: 46px" />
					<col v-for="column in page.columns" :key="column.label" :style="{ width: column.width + 'px' }" />
				</colgroup>
				<thead>
					<tr>
						<td aria-hidden="true"></td>
						<th v-for="column in page.columns" :key="column.label" scope="col">{{ column.label }}</th>
					</tr>
				</thead>
				<tbody>
					<tr
						v-for="(row, offset) in page.rows"
						:key="row.number"
						:data-first-row="(page.rowOffset === 0 && offset === 0) || undefined"
					>
						<th scope="row">{{ row.number }}</th>
						<td
							v-for="(cell, column) in row.cells"
							:key="column"
							:title="cell.text || undefined"
							:data-number="cell.numeric || undefined"
							:data-match="cellState(page.rowOffset + offset, page.columnOffset + column)"
							:data-active-match="cellActive(page.rowOffset + offset, page.columnOffset + column)"
						>
							{{ cell.text }}
						</td>
					</tr>
				</tbody>
			</table>
		</div>
		<UiEmptyState v-else :title="copy.office.emptyWorksheet" :icon="Table2" />
		<UiDialog v-model:open="settingsOpen" :title="copy.office.settings" :close-label="copy.editor.close">
			<div class="spreadsheet-preview__settings">
				<UiField :label="copy.office.rowsPerPage" v-slot="{ id }">
					<UiInput
						:id="id"
						v-model="rowsField"
						type="number"
						inputmode="numeric"
						min="10"
						max="2000"
						step="1"
					/>
				</UiField>
				<UiField :label="copy.office.maximumColumns" v-slot="{ id }">
					<UiInput
						:id="id"
						v-model="columnsField"
						type="number"
						inputmode="numeric"
						min="5"
						:max="spreadsheetMaximumColumns"
						step="1"
					/>
				</UiField>
				<p v-if="settingsError" role="alert">{{ copy.office.invalidLimits }}</p>
			</div>
			<template #footer>
				<UiButton appearance="ghost" @click="settingsOpen = false">{{ copy.cancel }}</UiButton>
				<UiButton tone="primary" @click="saveSettings">{{ copy.office.apply }}</UiButton>
			</template>
		</UiDialog>
	</div>
	<UiLoadingTiles v-else class="spreadsheet-preview__loading" :label="copy.previewStatus.loading" />
</template>

<style scoped>
	.spreadsheet-preview {
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
	}
	.spreadsheet-preview__tools {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 10px;
		padding: 6px 10px;
		border-bottom: 1px solid var(--ui-border);
		background: var(--ui-surface);
	}
	.spreadsheet-preview__sheets {
		display: flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
		max-width: min(100%, 240px);
	}
	.spreadsheet-preview__sheets > svg {
		flex: none;
		color: var(--ui-muted);
	}
	.spreadsheet-preview__sheets > span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.spreadsheet-preview__actions {
		display: flex;
		align-items: center;
		flex: none;
	}
	.spreadsheet-preview__pages,
	.spreadsheet-preview__pages > div {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 2px;
	}
	.spreadsheet-preview__pages {
		gap: 2px 8px;
		font-size: 12px;
		font-variant-numeric: tabular-nums;
	}
	.spreadsheet-preview__viewport {
		flex: 1;
		min-height: 0;
		min-width: 0;
		overflow: auto;
		touch-action: pan-x pan-y;
		scroll-padding: 28px 0 0 46px;
	}
	.spreadsheet-preview__grid {
		table-layout: fixed;
		border-spacing: 0;
		font-size: calc(13px * var(--preview-scale, 1));
	}
	.spreadsheet-preview__grid :is(td, th) {
		box-sizing: border-box;
		height: 28px;
		padding: 4px 8px;
		border-inline-end: 1px solid var(--ui-border);
		border-bottom: 1px solid var(--ui-border);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.spreadsheet-preview__grid [data-number] {
		text-align: end;
		font-variant-numeric: tabular-nums;
	}
	.spreadsheet-preview__grid [data-first-row] > td {
		background: color-mix(in srgb, var(--ui-primary) 7%, var(--ui-surface));
		font-weight: 600;
	}
	.spreadsheet-preview__grid td[data-match] {
		background: color-mix(in srgb, var(--ui-warning) 28%, var(--ui-surface));
	}
	.spreadsheet-preview__grid td[data-active-match] {
		background: color-mix(in srgb, var(--ui-warning) 49%, var(--ui-surface));
		box-shadow: inset 0 0 0 2px var(--ui-warning);
	}
	.spreadsheet-preview__grid thead :is(td, th),
	.spreadsheet-preview__grid tbody th {
		position: sticky;
		z-index: 1;
		background: var(--ui-surface);
		color: var(--ui-muted);
		text-align: center;
		font-weight: 500;
	}
	.spreadsheet-preview__grid thead :is(td, th) {
		top: 0;
	}
	.spreadsheet-preview__grid thead td,
	.spreadsheet-preview__grid tbody th {
		inset-inline-start: 0;
	}
	.spreadsheet-preview__grid thead td {
		z-index: 2;
	}
	.spreadsheet-preview__limit {
		margin: 0;
		padding: 4px 10px;
		font-size: 12px;
		color: var(--ui-muted);
	}
	.spreadsheet-preview__settings {
		display: grid;
		gap: 12px;
	}
	.spreadsheet-preview__loading {
		align-content: center;
	}
</style>
