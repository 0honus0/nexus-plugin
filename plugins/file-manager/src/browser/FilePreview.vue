<script setup lang="ts">
	import { computed, defineAsyncComponent, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from 'vue';
	import { useElementSize, useEventListener, useMediaQuery } from '@vueuse/core';
	import { useI18n } from 'vue-i18n';
	import type { FileManagerFile } from './file-document-types.js';
	import type { PluginBrowserLogApi } from 'nexus-terminal/browser';
	import {
		ArrowDownToLine,
		Columns2,
		Ellipsis,
		Eye,
		File,
		FilePenLine,
		Maximize,
		Minus,
		Pencil,
		Plus,
		RotateCw,
		Save,
		Search,
		ZoomIn,
	} from '@lucide/vue';
	import {
		UiButton,
		UiDialog,
		UiDropdownMenu,
		UiEmptyState,
		UiField,
		UiLoadingTiles,
		UiSelect,
	} from 'nexus-terminal/browser/ui';
	import type { EditorSettings } from './editor-preferences.js';
	import FileLocation from './FileLocation.vue';
	import {
		applyLineEndings,
		isDirty,
		lineEndings,
		openText,
		type LineEnding,
		type PreviewDocument,
	} from './preview-document.js';
	import type { DocxPreview } from './docx-preview.js';
	import type { SpreadsheetLocation, SpreadsheetSource } from './spreadsheet-preview.js';
	import { localized } from '../../../../shared/browser/i18n/messages.js';
	import { messages } from './messages.js';
	import {
		isTextEncoding,
		supportsBom,
		textEncodings,
		type EncodingChoice,
		type TextEncoding,
	} from '../shared/workspace-text-types.js';
	import { TextFileError } from './files/text-stream.js';

	import { usePinchZoom } from '../../../../shared/browser/composables/use-pinch-zoom.mjs';
	import './preview-scrollport.css';

	const CodeEditor = defineAsyncComponent(() => import('./CodeEditor.vue'));
	const props = defineProps<{
		tab: PreviewDocument;
		signal: AbortSignal;
		log: Pick<PluginBrowserLogApi, 'report'>;
		visible: boolean;
		focused: boolean;
		editorSettings: Readonly<EditorSettings>;
	}>();
	const emit = defineEmits<{ open: [file: FileManagerFile] }>();
	const { locale } = useI18n({ useScope: 'global' });
	const copy = computed(() => localized(messages, locale.value));
	const surface = useTemplateRef<HTMLElement>('surface');
	const { width } = useElementSize(surface);
	const touchFooter = useMediaQuery('(pointer: coarse)');
	const compactDesktopFooter = computed(() => !touchFooter.value && width.value > 0 && width.value <= 410);
	const state = ref<'loading' | 'tooLarge' | 'binary' | 'invalidText' | 'failed' | 'ready'>(
		props.tab.text ? 'ready' : 'loading',
	);
	const pdf = shallowRef<{ component: (typeof import('./PdfPreview.vue'))['default']; bytes: ArrayBuffer }>();
	const pdfPosition = ref({ page: 1, scale: 'page-width', outline: true });
	const docx = shallowRef<DocxPreview & { component: (typeof import('./DocxPreview.vue'))['default'] }>();
	const docxViewportWidth = ref(0);
	const spreadsheet = shallowRef<(typeof import('./SpreadsheetPreview.vue'))['default']>();
	const workbook = shallowRef<SpreadsheetSource>();
	const spreadsheetLocation = ref<SpreadsheetLocation>({ sheet: '', rowOffset: 0, columnOffset: 0 });
	const office = computed(() => props.tab.format.kind === 'docx' || props.tab.format.kind === 'spreadsheet');
	const objectUrl = ref('');
	const imageSize = ref<{ width: number; height: number }>();
	const paper = props.tab.format.kind === 'docx';
	const fitZoom = props.tab.format.kind === 'image' || paper;
	const zoom = ref<number | 'fit'>(fitZoom ? 'fit' : 100);
	const zoomFrame = ref<HTMLElement>();
	const percent = computed(() => (typeof zoom.value === 'number' ? zoom.value : 100));
	const zoomable = computed(() => state.value === 'ready' && !!(imageSize.value || docx.value || props.tab.text));
	const zoomLimits = fitZoom ? { min: 5, max: 400 } : { min: 50, max: 250 };
	const reloadPrompt = ref(false);
	const pendingEncoding = ref<EncodingChoice>();
	let request: AbortController | undefined;
	const lifetime = new AbortController();
	const active = AbortSignal.any([props.signal, lifetime.signal]);

	const editor = computed(() => ('language' in props.tab.format ? props.tab.format.language : undefined));
	const codeEditor = ref<{ openSearch(): void }>();

	const editorVisible = computed(() => props.tab.mode !== 'preview' || props.tab.format.kind === 'text');
	const editorOpened = ref(editorVisible.value);
	const markdownRenderer = shallowRef<typeof import('./preview-markdown.js').renderMarkdown>();
	const saveEncodingOpen = ref(false);
	const saveEncoding = ref<TextEncoding>('utf-8');
	const saveEncodingOptions = Object.entries(textEncodings).map(([value, label]) => ({ value, label }));
	const encodingOptions = computed(() => [{ value: 'auto', label: copy.value.autoEncoding }, ...saveEncodingOptions]);
	const encodingValue = computed(() => props.tab.text?.encoding ?? props.tab.encodingChoice);
	const endingOptions = computed(() =>
		Object.entries(lineEndings)
			.filter(([value]) => value !== 'mixed' || props.tab.text?.originalLineEnding === 'mixed')
			.map(([value, label]) => ({ value, label: value === 'mixed' ? copy.value.mixedEndings : label })),
	);
	const dirty = computed(() => isDirty(props.tab));
	const readOnly = computed(() => props.tab.file.source.readOnly);
	const source = computed(() => props.tab.text?.draft ?? '');
	const markdown = computed(() => markdownRenderer.value?.(source.value, props.tab.file.path) ?? '');
	const csv = computed(() => ({ text: source.value }));
	const imageStyle = computed(() =>
		zoom.value === 'fit' || !imageSize.value
			? undefined
			: {
					width: (imageSize.value.width * zoom.value) / 100 + 'px',
					height: (imageSize.value.height * zoom.value) / 100 + 'px',
				},
	);
	const docxFit = computed(() =>
		docx.value && docxViewportWidth.value ? Math.min(1, docxViewportWidth.value / docx.value.fitWidth) : 1,
	);
	const docxScale = computed(() => (zoom.value === 'fit' ? docxFit.value : zoom.value / 100));
	const modeIcons = { preview: Eye, split: Columns2, edit: Pencil };
	const modeOptions = computed(() => {
		const modes =
			props.tab.format.kind === 'markdown'
				? (['preview', 'split', 'edit'] as const)
				: (['preview', 'edit'] as const);
		return modes.map((mode) => ({
			id: 'mode:' + mode,
			mode,
			label: copy.value[mode === 'preview' ? 'rendered' : mode],
			icon: modeIcons[mode],
		}));
	});
	const zoomLabel = computed(() => (zoom.value === 'fit' ? copy.value.fit : zoom.value + '%'));
	const zoomActions = computed(() => [
		{ id: 'zoomOut', label: copy.value.zoomOut, icon: Minus, disabled: zoom.value === zoomLimits.min },
		{ id: 'zoomIn', label: copy.value.zoomIn, icon: Plus, disabled: zoom.value === zoomLimits.max },
		{
			id: 'actualSize',
			label: fitZoom ? copy.value.actualSize : copy.value.resetZoom,
			icon: ZoomIn,
			disabled: zoom.value === 100,
		},
		...(fitZoom ? [{ id: 'fit', label: copy.value.fit, icon: Maximize, disabled: zoom.value === 'fit' }] : []),
	]);
	const fileActions = computed(() => [
		...(editor.value && editorVisible.value && state.value === 'ready'
			? [{ id: 'find', label: copy.value.find, icon: Search, disabled: !codeEditor.value }]
			: []),
		...(props.tab.text && state.value === 'ready'
			? [
					{
						id: 'saveEncoding',
						label: copy.value.saveEncoding,
						icon: FilePenLine,
						disabled: readOnly.value || !dirty.value || props.tab.saving,
					},
				]
			: []),
		{ id: 'download', label: copy.value.download, icon: ArrowDownToLine },
		{
			id: 'refresh',
			label: copy.value.refresh,
			icon: RotateCw,
			disabled: readOnly.value || state.value === 'loading' || props.tab.saving,
		},
	]);

	const overflowActions = computed(() => [
		...fileActions.value,
		...(zoomable.value && !fitZoom
			? zoomActions.value.map((action) => ({
					...action,
					label: action.id === 'actualSize' ? `${action.label} · ${zoomLabel.value}` : action.label,
					separatorBefore: action.id === 'zoomOut',
				}))
			: []),
		...(compactDesktopFooter.value && editor.value && state.value === 'ready'
			? modeOptions.value.map((option, index) => ({
					...option,
					separatorBefore: index === 0,
					disabled: option.mode === props.tab.mode,
				}))
			: []),
	]);

	function runFileAction(id: string) {
		const viewMode = modeOptions.value.find((option) => option.id === id)?.mode;
		if (viewMode) props.tab.mode = viewMode;
		else if (id === 'find') codeEditor.value?.openSearch();
		else if (id === 'saveEncoding' && props.tab.text && dirty.value && !readOnly.value && !props.tab.saving) {
			saveEncoding.value = 'utf-8';
			saveEncodingOpen.value = true;
		} else if (id === 'refresh') reload();
		else if (id === 'download') download();
		else if (id === 'zoomIn') setZoom(currentZoom() + (imageSize.value ? 25 : 10));
		else if (id === 'zoomOut') setZoom(currentZoom() - (imageSize.value ? 25 : 10));
		else if (id === 'actualSize') setZoom(100);
		else if (id === 'fit' && fitZoom) zoom.value = 'fit';
	}

	function report(
		code: keyof typeof messages.en.notices | 'WORKSPACE_PATH_COPY_FAILED',
		level: 'info' | 'warn' = 'warn',
	) {
		if (!active.aborted) props.log.report({ code, level, userVisible: true });
	}

	function errorCode(cause: unknown) {
		return cause instanceof Error && 'code' in cause ? cause.code : undefined;
	}

	async function copyFilePath() {
		try {
			await navigator.clipboard.writeText(props.tab.file.path);
			report('FILE_PREVIEW_PATH_COPIED', 'info');
		} catch {
			report('WORKSPACE_PATH_COPY_FAILED');
		}
	}

	watch(editorVisible, (visible) => {
		if (visible) editorOpened.value = true;
	});

	function releaseObject() {
		if (objectUrl.value) URL.revokeObjectURL(objectUrl.value);
		objectUrl.value = '';
	}

	async function load(choice = props.tab.encodingChoice, reopen = false) {
		const { tab } = props;
		const { file, format } = tab;
		request?.abort();
		const controller = new AbortController();
		request = controller;
		const signal = AbortSignal.any([active, controller.signal]);
		state.value = 'loading';
		editorOpened.value = editorVisible.value;
		reloadPrompt.value = false;
		pendingEncoding.value = undefined;
		releaseObject();
		imageSize.value = undefined;
		pdf.value = undefined;
		docx.value = undefined;
		workbook.value = undefined;
		try {
			if ('language' in format) {
				const decoded = await file.readText(
					{
						maxBytes: format.maxBytes,
						encoding: choice,
						fallback: format.encodingHint,
						expectedHash: reopen ? (tab.text?.hash ?? tab.undecodedHash) : undefined,
					},
					signal,
				);
				if (signal.aborted) return;
				if (format.kind === 'markdown') {
					const { renderMarkdown } = await import('./preview-markdown.js');
					if (signal.aborted) return;
					markdownRenderer.value = renderMarkdown;
				} else if (format.kind === 'csv') {
					const { default: component } = await import('./SpreadsheetPreview.vue');
					if (signal.aborted) return;
					spreadsheet.value = component;
				}
				file.source.signal.throwIfAborted();
				tab.undecodedHash = undefined;
				tab.encodingChoice = choice;
				tab.text = openText(decoded);
			} else {
				const bytes = await file.read(format.maxBytes, signal);
				if (signal.aborted) return;
				if (format.kind === 'pdf') {
					const { default: component } = await import('./PdfPreview.vue');
					if (signal.aborted) return;
					pdf.value = { component, bytes };
				} else if (format.kind === 'docx') {
					const [{ renderDocxPreview }, { default: component }] = await Promise.all([
						import('./docx-preview.js'),
						import('./DocxPreview.vue'),
					]);
					if (signal.aborted) return;
					const rendered = await renderDocxPreview(bytes, signal);
					if (signal.aborted) return;
					docx.value = { ...rendered, component };
				} else if (format.kind === 'spreadsheet') {
					const { default: component } = await import('./SpreadsheetPreview.vue');
					if (signal.aborted) return;
					spreadsheet.value = component;
					workbook.value = { bytes, extension: format.extension };
				} else if ('mime' in format) {
					objectUrl.value = URL.createObjectURL(new Blob([bytes], { type: format.mime }));
				}
			}
			state.value = 'ready';
		} catch (cause) {
			if (signal.aborted) return;
			if (file.source.signal.aborted) {
				state.value = tab.text ? 'ready' : 'failed';
				return;
			}
			const code = errorCode(cause);
			const decodeFailed = code === 'WORKSPACE_TEXT_BINARY' || code === 'WORKSPACE_TEXT_INVALID';
			const tooLarge =
				code === 'WORKSPACE_PREVIEW_TOO_LARGE' ||
				(cause instanceof Error &&
					(cause.message === 'WORKSPACE_PREVIEW_TOO_LARGE' || cause.message === 'OFFICE_PREVIEW_TOO_LARGE'));
			if (code === 'WORKSPACE_CONFLICT') report('FILE_PREVIEW_CONFLICT');
			else if (tab.text)
				report(
					decodeFailed
						? 'FILE_PREVIEW_DECODE_FAILED'
						: tooLarge
							? 'FILE_PREVIEW_TOO_LARGE'
							: 'FILE_PREVIEW_READ_FAILED',
				);
			if (tab.text) state.value = 'ready';
			else if (decodeFailed) {
				if (cause instanceof TextFileError && cause.hash) tab.undecodedHash = cause.hash;
				tab.encodingChoice = choice;
				state.value = code === 'WORKSPACE_TEXT_BINARY' ? 'binary' : 'invalidText';
			} else state.value = tooLarge ? 'tooLarge' : 'failed';
		}
	}

	function failSpreadsheet(reason: 'failed' | 'tooLarge') {
		workbook.value = undefined;
		state.value = reason;
	}

	function reload() {
		if (readOnly.value || props.tab.saving || state.value === 'loading') return;
		pendingEncoding.value = undefined;
		if (dirty.value) reloadPrompt.value = true;
		else void load();
	}

	function chooseEncoding(value: unknown) {
		if (value !== 'auto' && !isTextEncoding(value)) return;
		if (readOnly.value || props.tab.saving || state.value === 'loading') return;

		if (dirty.value) {
			pendingEncoding.value = value;
			reloadPrompt.value = true;
		} else void load(value, true);
	}

	function confirmReload() {
		if (readOnly.value || props.tab.saving || state.value === 'loading') return;
		const choice = pendingEncoding.value;
		void load(choice, choice !== undefined);
	}

	function chooseLineEnding(value: unknown) {
		const { text, saving } = props.tab;
		if (readOnly.value || !text || saving || state.value !== 'ready') return;
		if (value !== '\n' && value !== '\r\n' && value !== '\r' && value !== 'mixed') return;
		if (value === 'mixed' && text.originalLineEnding !== 'mixed') return;
		const ending: LineEnding = value;
		text.lineEnding = ending;
	}

	async function save(target?: TextEncoding) {
		const { tab } = props;
		const { format, text } = tab;
		if (
			readOnly.value ||
			!('language' in format) ||
			!text ||
			!dirty.value ||
			tab.saving ||
			active.aborted ||
			state.value !== 'ready'
		)
			return;
		const { draft, lineEnding } = text;
		tab.saving = true;
		try {
			const content = applyLineEndings(draft, lineEnding, text.mixedLineEndings);
			// Blob silently substitutes unpaired surrogate code units.
			if (/[\0\uD800-\uDFFF]/u.test(content)) {
				report('FILE_PREVIEW_INVALID_CHARACTERS');
				return;
			}
			const encoding = target ?? text.encoding;
			const saved = await tab.file.saveText(
				new Blob([content]),
				{
					encoding,
					bom: text.bom && supportsBom(encoding),
					maxBytes: format.maxBytes,
					expectedHash: text.hash,
				},
				active,
			);
			if (active.aborted || tab.file.source.signal.aborted) return;
			if (target) tab.encodingChoice = target;
			Object.assign(text, saved);
			text.original = draft;
			text.originalLineEnding = lineEnding;
			text.mixedLineEndings = lineEnding === 'mixed' ? (content.match(/\r\n|\r|\n/gu) ?? []) : [];
			report('FILE_PREVIEW_SAVED', 'info');
		} catch (cause) {
			if (active.aborted || tab.file.source.signal.aborted) return;
			const code = errorCode(cause);
			if (code === 'WORKSPACE_TEXT_UNREPRESENTABLE') report('FILE_PREVIEW_UNREPRESENTABLE');
			else if (code === 'WORKSPACE_TEXT_INVALID' || code === 'WORKSPACE_TEXT_BINARY')
				report('FILE_PREVIEW_INVALID_CHARACTERS');
			else if (code === 'WORKSPACE_PREVIEW_TOO_LARGE') report('FILE_PREVIEW_TOO_LARGE');
			else if (code === 'WORKSPACE_CONFLICT') report('FILE_PREVIEW_CONFLICT');
			else if (code === 'WORKSPACE_ATOMIC_SAVE_UNAVAILABLE') report('FILE_PREVIEW_ATOMIC_SAVE_UNAVAILABLE');
			else if (code === 'WORKSPACE_TRANSFER_UNKNOWN' || cause instanceof TypeError)
				report('FILE_PREVIEW_SAVE_UNKNOWN');
			else report('FILE_PREVIEW_SAVE_FAILED');
		} finally {
			tab.saving = false;
		}
	}

	function onImageLoad(event: Event) {
		const img = event.currentTarget as HTMLImageElement;
		imageSize.value = { width: img.naturalWidth, height: img.naturalHeight };
	}

	function currentZoom() {
		if (paper && zoom.value === 'fit') return docxFit.value * 100;
		const size = imageSize.value;
		const frame = zoomFrame.value;
		if (typeof zoom.value === 'number' || !size || !frame) return percent.value;
		return (
			100 *
			Math.min(
				1,
				Math.max(0, frame.clientWidth - 32) / size.width,
				Math.max(0, frame.clientHeight - 32) / size.height,
			)
		);
	}

	function setZoom(value: number) {
		if (!zoomable.value) return;
		zoom.value = Math.max(zoomLimits.min, Math.min(zoomLimits.max, Math.round(value)));
	}

	useEventListener(
		zoomFrame,
		'wheel',
		(event) => {
			if (!event.ctrlKey || !zoomable.value || !event.deltaY) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1);
			setZoom(currentZoom() - Math.sign(pixels) * Math.min(20, Math.max(1, Math.abs(pixels) / 8)));
		},
		{ passive: false, capture: true },
	);

	let pinchBaseline = 100;
	usePinchZoom(
		zoomFrame,
		() => {
			pinchBaseline = currentZoom();
		},
		(ratio) => setZoom(pinchBaseline * ratio),
	);

	function shortcut(event: KeyboardEvent) {
		if (
			props.focused &&
			!event.isComposing &&
			(event.ctrlKey || event.metaKey) &&
			event.key.toLowerCase() === 's'
		) {
			event.preventDefault();
			void save();
		}
	}

	let linkRequest: AbortController | undefined;
	watch(
		() => props.visible,
		(visible) => {
			if (!visible) {
				linkRequest?.abort();
			}
		},
	);

	async function openMarkdownLink(event: MouseEvent) {
		const button =
			event.target instanceof Element && event.target.closest<HTMLButtonElement>('button[data-remote-path]');
		if (readOnly.value || !button || !button.dataset.remotePath) return;
		linkRequest?.abort();
		linkRequest = new AbortController();
		const signal = AbortSignal.any([active, linkRequest.signal]);
		try {
			const linked = await props.tab.file.resolvePath(button.dataset.remotePath, signal);
			if (!signal.aborted && !readOnly.value) emit('open', linked);
		} catch {
			if (!signal.aborted) report('FILE_PREVIEW_LINK_FAILED');
		}
	}

	function download() {
		if (readOnly.value) return;
		void props.tab.file.download(active).catch(() => report('FILE_PREVIEW_DOWNLOAD_FAILED'));
	}

	onScopeDispose(() => {
		lifetime.abort();
		releaseObject();
	});
	if (!props.tab.text) void load();
</script>

<template>
	<section ref="surface" class="file-preview" :aria-label="tab.file.name" @keydown.capture="shortcut">
		<UiEmptyState v-if="state === 'binary'" :icon="File" :title="copy.previewStatus.binary">
			<UiButton tone="primary" :disabled="readOnly" @click="download">
				<template #leading><ArrowDownToLine :size="16" /></template>
				{{ copy.download }}
			</UiButton>
		</UiEmptyState>
		<UiEmptyState v-else-if="office && state === 'failed'" :icon="File" :title="copy.office.failed">
			<UiButton tone="primary" :disabled="readOnly" @click="download">
				<template #leading><ArrowDownToLine :size="16" /></template>
				{{ copy.download }}
			</UiButton>
			<UiButton appearance="ghost" :disabled="readOnly" @click="reload">{{ copy.refresh }}</UiButton>
		</UiEmptyState>
		<template v-else-if="state === 'ready'">
			<div v-if="tab.format.kind === 'image'" ref="zoomFrame" class="file-preview__image">
				<img
					:src="objectUrl"
					:alt="tab.file.name"
					:style="imageStyle"
					:data-fit="zoom === 'fit' || undefined"
					@load="onImageLoad"
					@error="state = 'failed'"
				/>
			</div>
			<component
				:is="pdf.component"
				v-else-if="pdf"
				v-model:position="pdfPosition"
				:bytes="pdf.bytes"
				:signal="active"
				:visible="visible"
				:focused="focused"
				@failed="
					state = 'failed';
					pdf = undefined;
				"
			/>
			<component
				:is="docx.component"
				v-else-if="docx"
				:html="docx.html"
				:scale="docxScale"
				:title="tab.file.name"
				:focused="focused"
				@resize="docxViewportWidth = $event"
			/>
			<component
				:is="spreadsheet"
				v-else-if="spreadsheet && workbook"
				v-model:location="spreadsheetLocation"
				:source="workbook"
				:focused="focused"
				@failed="failSpreadsheet"
			/>
			<div
				v-else-if="tab.text && editor"
				ref="zoomFrame"
				class="file-preview__document"
				:style="{ '--preview-scale': percent / 100 }"
				:data-split="tab.mode === 'split' || undefined"
			>
				<CodeEditor
					v-if="editorOpened"
					v-show="editorVisible"
					ref="codeEditor"
					v-model="tab.text.draft"
					v-model:view-state="tab.editorViewState"
					:language="editor"
					:label="tab.mode === 'preview' ? copy.rendered : copy.edit"
					:settings="editorSettings"
					:scale="percent"
					:visible="visible && editorVisible"
					:read-only="readOnly || tab.mode === 'preview'"
				/>
				<div
					v-if="tab.mode !== 'edit' && tab.format.kind === 'markdown'"
					class="file-preview__body preview-scrollport"
					role="region"
					:aria-label="copy.rendered"
					tabindex="0"
					data-ui-selection="text"
				>
					<article class="file-preview__markdown" @click="openMarkdownLink" v-html="markdown" />
				</div>
				<component
					:is="spreadsheet"
					v-if="spreadsheet && tab.mode === 'preview' && tab.format.kind === 'csv'"
					v-model:location="spreadsheetLocation"
					:source="csv"
					:focused="focused"
					@failed="failSpreadsheet"
				/>
			</div>
		</template>
		<UiLoadingTiles
			v-else-if="state === 'loading'"
			class="file-preview__loader"
			:label="copy.previewStatus.loading"
		/>
		<UiEmptyState v-else :icon="File" :title="copy.previewStatus[state]" />

		<footer class="file-preview__footer" :data-touch="touchFooter || undefined">
			<div class="file-preview__info">
				<FileLocation
					:address="tab.file.serverLabel"
					:path="tab.file.path"
					:label="copy.editor.location"
					:copy-label="copy.editor.copyPath"
					:visible="visible"
					@copy="copyFilePath"
				/>
				<span v-if="imageSize" class="file-preview__metadata"
					>{{ imageSize.width }} × {{ imageSize.height }}</span
				>
			</div>
			<div v-if="state === 'binary' && editor" class="file-preview__tools">
				<UiSelect
					class="file-preview__encoding"
					density="compact"
					:model-value="encodingValue"
					:options="encodingOptions"
					:aria-label="copy.reopenEncoding"
					:disabled="readOnly"
					@update:model-value="chooseEncoding"
				/>
			</div>
			<div v-else-if="state !== 'binary' && !(office && state === 'failed')" class="file-preview__tools">
				<UiSelect
					v-if="editor"
					class="file-preview__encoding"
					density="compact"
					:model-value="encodingValue"
					:options="encodingOptions"
					:aria-label="copy.reopenEncoding"
					:disabled="readOnly || state === 'loading' || tab.saving"
					@update:model-value="chooseEncoding"
				/>
				<UiSelect
					v-if="tab.text && editorVisible && state === 'ready'"
					class="file-preview__endings"
					density="compact"
					:model-value="tab.text.lineEnding"
					:options="endingOptions"
					:aria-label="copy.lineEnding"
					:disabled="readOnly || tab.saving"
					@update:model-value="chooseLineEnding"
				/>
				<div
					v-if="editor && state === 'ready' && !compactDesktopFooter"
					class="file-preview__modes"
					:aria-label="copy.viewMode"
					role="group"
				>
					<button
						v-for="{ mode, label, icon } in modeOptions"
						:key="mode"
						type="button"
						:aria-pressed="tab.mode === mode"
						:aria-label="label"
						:data-ui-tooltip="label"
						@click="tab.mode = mode"
					>
						<span>{{ label }}</span>
						<component :is="icon" :size="15" aria-hidden="true" />
					</button>
				</div>
				<UiDropdownMenu v-if="zoomable" :items="zoomActions" @select="runFileAction">
					<UiButton
						class="file-preview__zoom file-preview__scale"
						:data-fit-zoom="fitZoom || undefined"
						appearance="ghost"
						density="compact"
						:aria-label="copy.zoom + ' · ' + zoomLabel"
						:title="copy.zoom"
					>
						<template #leading><ZoomIn :size="15" /></template>
						{{ zoomLabel }}
					</UiButton>
				</UiDropdownMenu>
				<UiButton
					v-for="action in fileActions"
					:key="action.id"
					class="file-preview__file-action"
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="action.label"
					:title="action.label"
					:disabled="action.disabled"
					@click="runFileAction(action.id)"
					><component :is="action.icon" :size="15"
				/></UiButton>
				<UiDropdownMenu :items="overflowActions" @select="runFileAction">
					<UiButton
						class="file-preview__more"
						appearance="ghost"
						density="compact"
						icon-only
						:aria-label="copy.moreActions"
						:title="copy.moreActions"
						><Ellipsis :size="17"
					/></UiButton>
				</UiDropdownMenu>
				<UiButton
					v-if="editor && tab.text && state === 'ready'"
					appearance="ghost"
					density="compact"
					icon-only
					class="file-preview__save"
					:aria-label="copy.save"
					:title="copy.save"
					:loading="tab.saving"
					loading-animation="spinner"
					:disabled="readOnly || !dirty || tab.saving"
					@mousedown.prevent
					@click="save()"
					><Save :size="15"
				/></UiButton>
			</div>
		</footer>

		<UiDialog v-model:open="saveEncodingOpen" :title="copy.saveEncoding" :close-label="copy.editor.close">
			<UiField :label="copy.encoding" v-slot="field">
				<UiSelect
					:id="field.id"
					:model-value="saveEncoding"
					:options="saveEncodingOptions"
					@update:model-value="isTextEncoding($event) && (saveEncoding = $event)"
				/>
			</UiField>
			<p v-if="tab.text?.bom && !supportsBom(saveEncoding)">{{ copy.removeBom }}</p>
			<template #footer>
				<UiButton appearance="ghost" @click="saveEncodingOpen = false">{{ copy.cancel }}</UiButton>
				<UiButton
					tone="primary"
					:disabled="readOnly || !dirty || tab.saving"
					@click="
						saveEncodingOpen = false;
						save(saveEncoding);
					"
					>{{ copy.save }}</UiButton
				>
			</template>
		</UiDialog>

		<UiDialog
			v-model:open="reloadPrompt"
			:title="pendingEncoding ? copy.reopenEncoding : copy.refresh"
			:close-label="copy.editor.close"
		>
			<p>{{ copy.discardQuestion }}</p>
			<template #footer>
				<UiButton appearance="ghost" @click="reloadPrompt = false">{{ copy.cancel }}</UiButton>
				<UiButton tone="danger" @click="confirmReload">{{ copy.discard }}</UiButton>
			</template>
		</UiDialog>
	</section>
</template>

<style scoped>
	.file-preview {
		container: file-preview / inline-size;
		display: grid;
		grid-template-rows: minmax(0, 1fr) auto;
		grid-template-columns: minmax(0, 1fr);
		height: 100%;
		min-height: 0;
		color: var(--ui-text);
	}
	.file-preview__document,
	.file-preview__document :deep(.monaco-scrollable-element) {
		touch-action: pan-x pan-y;
	}
	.file-preview__document {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		grid-template-rows: minmax(0, 1fr);
		min-height: 0;
		min-width: 0;
	}
	.file-preview__document[data-split] {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}
	.file-preview__document[data-split] .file-preview__body {
		border-inline-start: 1px solid var(--ui-border);
	}
	@container file-preview (max-width: 620px) {
		.file-preview__document[data-split] {
			grid-template-columns: minmax(0, 1fr);
			grid-template-rows: repeat(2, minmax(0, 1fr));
		}
		.file-preview__document[data-split] .file-preview__body {
			border-inline-start: 0;
			border-block-start: 1px solid var(--ui-border);
		}
	}
	.file-preview__body,
	.file-preview__image {
		touch-action: pan-x pan-y;
	}
	.file-preview__image {
		display: flex;
		min-height: 0;
		min-width: 0;
		overflow: auto;
		padding: 16px;
		background-color: color-mix(in srgb, var(--ui-text) 4%, var(--ui-surface));
	}
	.file-preview__image > img {
		display: block;
		flex: none;
		margin: auto;
		object-fit: contain;
	}
	.file-preview__image > img[data-fit] {
		width: auto;
		height: auto;
		max-width: 100%;
		max-height: 100%;
	}
	.file-preview__markdown {
		padding: clamp(16px, 4vw, 36px);
		overflow-wrap: anywhere;
		font-size: calc(14px * var(--preview-scale, 1));
		line-height: 1.7;
	}
	.file-preview__markdown :deep(> :first-child) {
		margin-block-start: 0;
	}
	.file-preview__markdown :deep(> :not(pre, table)) {
		box-sizing: border-box;
		max-inline-size: 74ch;
		margin-inline: auto;
	}
	.file-preview__markdown :deep(button[data-remote-path]) {
		padding: 0;
		border: 0;
		background: none;
		font: inherit;
		text-align: inherit;
		text-decoration: underline;
		text-underline-offset: 0.15em;
		cursor: pointer;
	}
	.file-preview__markdown :deep(button[data-remote-path]),
	.file-preview__markdown :deep(a) {
		color: var(--ui-primary);
	}
	.file-preview__markdown :deep(pre) {
		box-sizing: border-box;
		inline-size: max-content;
		min-inline-size: min(100%, 74ch);
		margin: 0 auto;
		padding: 16px;
		font: 0.93em/1.65 var(--ui-font-mono, ui-monospace, monospace);
		tab-size: 4;
		border: 1px solid var(--ui-border);
		border-radius: 7px;
		background: color-mix(in srgb, var(--ui-text) 5%, var(--ui-surface));
	}
	.file-preview__markdown :deep(blockquote) {
		padding-inline: 1em;
		border-inline-start: 3px solid var(--ui-border);
		color: var(--ui-muted);
	}
	.file-preview__markdown :deep(table) {
		width: max-content;
		margin-inline: auto;
		border-collapse: collapse;
		text-align: start;
	}
	.file-preview__markdown :deep(td),
	.file-preview__markdown :deep(th) {
		max-width: 44ch;
		padding: 6px 12px;
		border: 1px solid var(--ui-border);
		text-align: start;
		overflow-wrap: anywhere;
	}
	.file-preview__loader {
		place-self: center;
	}
	.file-preview__footer {
		display: flex;
		align-items: center;
		min-width: 0;
		min-height: 40px;
		gap: 8px;
		padding: 4px 10px;
		border-top: 1px solid var(--ui-border);
		background: color-mix(in srgb, var(--ui-text) 4%, var(--ui-surface));
	}
	.file-preview__info {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		flex: 1;
		color: var(--ui-muted);
		font-size: 12px;
	}
	.file-preview__metadata {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.file-preview__tools,
	.file-preview__modes {
		display: flex;
		align-items: center;
		gap: 2px;
		flex: none;
	}
	.file-preview__encoding {
		max-width: 130px;
		margin-inline-end: 4px;
	}
	.file-preview__endings {
		flex: none;
		max-width: 80px;
	}
	.file-preview__more,
	.file-preview__modes svg {
		display: none;
	}
	.file-preview__modes {
		margin-inline-end: 4px;
		padding: 2px;
		border: 1px solid var(--ui-border);
		border-radius: 7px;
	}
	.file-preview__modes button {
		border: 0;
		border-radius: 5px;
		background: transparent;
		padding: 3px 7px;
		color: var(--ui-muted);
		font: inherit;
		font-size: 12px;
		cursor: pointer;
	}
	.file-preview__modes button[aria-pressed='true'] {
		color: var(--ui-text);
		background: color-mix(in srgb, var(--ui-primary) 15%, var(--ui-surface));
	}
	.file-preview__scale {
		font-size: 12px;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	@container file-preview (max-width: 620px) {
		.file-preview__footer {
			gap: 5px;
			padding-inline: 7px;
		}
		.file-preview__info {
			min-inline-size: min(104px, 32cqi);
			gap: 4px;
		}
		.file-preview__footer[data-touch] {
			flex-wrap: wrap;
		}
		.file-preview__footer[data-touch] .file-preview__info {
			flex: 1 1 auto;
			min-inline-size: 0;
			max-inline-size: 100%;
		}
		.file-preview__tools {
			--ui-button-height: 30px;
			flex: 0 1 auto;
			min-width: 0;
			margin-inline-start: auto;
		}
		.file-preview__tools > button {
			flex-shrink: 0;
		}
		.file-preview__tools > .file-preview__encoding {
			flex: 0 1 auto;
			min-width: 58px;
			max-width: 124px;
			margin-inline-end: 2px;
		}
		.file-preview__endings {
			max-width: 63px;
		}
		.file-preview__modes {
			margin-inline-end: 2px;
		}
		.file-preview__modes button {
			display: grid;
			place-items: center;
			width: 26px;
			height: 26px;
			padding: 0;
		}
		.file-preview__file-action,
		.file-preview__zoom:not([data-fit-zoom]),
		.file-preview__modes span {
			display: none;
		}
		.file-preview__more,
		.file-preview__modes svg {
			display: inline-flex;
		}
	}
</style>
