<script lang="ts">
	import { createSharedComposable } from '@vueuse/core';
	import { onScopeDispose } from 'vue';
	import type { Environment } from 'monaco-editor/editor/editor.api';
	import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
	import JsonWorker from 'monaco-editor/language/json/json.worker?worker';

	// Monaco reads a page global. Share its binding across simultaneous editors.
	const useEditorWorkers = createSharedComposable(() => {
		const environment = globalThis as typeof globalThis & { MonacoEnvironment?: Environment };
		const previous = environment.MonacoEnvironment;
		const installed: Environment = {
			...previous,

			getWorker: (_, label) => (label === 'json' ? new JsonWorker() : new EditorWorker()),
		};
		environment.MonacoEnvironment = installed;
		onScopeDispose(() => {
			if (environment.MonacoEnvironment !== installed) return;
			if (previous) environment.MonacoEnvironment = previous;
			else delete environment.MonacoEnvironment;
		});
	});
</script>
<script setup lang="ts">
	import 'monaco-editor/editor/browser/coreCommands';
	import 'monaco-editor/features/codicon/register';
	import 'monaco-editor/features/bracketMatching/register';
	import 'monaco-editor/features/comment/register';
	import 'monaco-editor/features/contextmenu/register';
	import 'monaco-editor/features/find/register';
	import 'monaco-editor/features/folding/register';
	import 'monaco-editor/features/indentation/register';
	import 'monaco-editor/features/stickyScroll/register';
	import 'monaco-editor/features/tokenization/register';
	import 'monaco-editor/languages/definitions/bat/register';
	import 'monaco-editor/languages/definitions/cpp/register';
	import 'monaco-editor/languages/definitions/csharp/register';
	import 'monaco-editor/languages/definitions/css/register';
	import 'monaco-editor/languages/definitions/dockerfile/register';
	import 'monaco-editor/languages/definitions/go/register';
	import 'monaco-editor/languages/definitions/html/register';
	import 'monaco-editor/languages/definitions/ini/register';
	import 'monaco-editor/languages/definitions/java/register';
	import 'monaco-editor/languages/definitions/javascript/register';
	import 'monaco-editor/languages/definitions/less/register';
	import 'monaco-editor/languages/definitions/markdown/register';
	import 'monaco-editor/languages/definitions/php/register';
	import 'monaco-editor/languages/definitions/python/register';
	import 'monaco-editor/languages/definitions/ruby/register';
	import 'monaco-editor/languages/definitions/rust/register';
	import 'monaco-editor/languages/definitions/scss/register';
	import 'monaco-editor/languages/definitions/shell/register';
	import 'monaco-editor/languages/definitions/sql/register';
	import 'monaco-editor/languages/definitions/typescript/register';
	import 'monaco-editor/languages/definitions/xml/register';
	import 'monaco-editor/languages/definitions/yaml/register';
	// The JSON worker factory loads editor contributions that must register before the first editor.
	import 'monaco-editor/internal/common/workers';
	import 'monaco-editor/language/json/monaco.contribution';
	import { editor } from 'monaco-editor/editor/editor.api';
	import { nextTick, onMounted, useTemplateRef, watch } from 'vue';
	import { useEventListener, useMutationObserver, useResizeObserver } from '@vueuse/core';
	import type { EditorSettings } from './editor-preferences.js';

	const props = defineProps<{
		modelValue: string;
		language: string;
		label: string;
		settings: Readonly<EditorSettings>;
		scale: number;
		visible: boolean;
		readOnly?: boolean;
	}>();
	const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
	const viewState = defineModel<editor.ICodeEditorViewState>('viewState');
	const host = useTemplateRef('host');
	const root = document.documentElement;
	const minimapMinimumWidth = 520;
	let instance: editor.IStandaloneCodeEditor | undefined;
	let model: editor.ITextModel | undefined;
	let restore = true;
	let pinch = false;

	function editorTheme(): 'vs' | 'vs-dark' {
		const { uiMode, uiThemeMode } = root.dataset;
		return uiThemeMode === 'dark' || (uiThemeMode !== 'light' && uiMode === 'dark') ? 'vs-dark' : 'vs';
	}

	useMutationObserver(
		root,
		() => {
			if (instance) editor.setTheme(editorTheme());
		},
		{ attributeFilter: ['data-ui-mode', 'data-ui-theme-mode'] },
	);

	function layout() {
		const width = host.value?.clientWidth ?? 0;
		const height = host.value?.clientHeight ?? 0;
		if (!instance || !props.visible || !width || !height) return;
		const wide = width >= minimapMinimumWidth;
		instance.updateOptions({
			fontSize: ((wide ? props.settings.wideFontSize : props.settings.narrowFontSize) * props.scale) / 100,
			fontFamily: props.settings.fontFamily || editor.EditorOptions.fontFamily.defaultValue,
			minimap: { enabled: wide, renderCharacters: false },
			padding: { top: wide ? 12 : 8, bottom: 12 },
			scrollbar: { verticalScrollbarSize: wide ? 10 : 6, horizontalScrollbarSize: 10 },
			wordWrap: wide ? 'off' : 'on',
		});
		instance.layout({ width, height });
		if (restore && viewState.value) instance.restoreViewState(viewState.value);
		restore = false;
	}

	useResizeObserver(host, layout);

	useEventListener(
		host,
		'touchstart',
		(event) => {
			pinch = event.touches.length > 1;
			const focused = document.activeElement;
			if (pinch && focused instanceof HTMLElement && host.value?.contains(focused)) focused.blur();
		},
		{ capture: true, passive: true },
	);
	// Monaco delivers these gestures after the native touch event, including the last finger of a pinch.
	useEventListener(
		host,
		['-monaco-gesturetap', '-monaco-gesturechange', '-monaco-gesturecontextmenu'],
		(event) => {
			if (pinch) event.stopImmediatePropagation();
		},
		{ capture: true },
	);

	useEditorWorkers();
	onMounted(() => {
		model = editor.createModel(props.modelValue, props.language === 'text' ? 'plaintext' : props.language);
		instance = editor.create(host.value!, {
			model,
			ariaLabel: props.label,
			automaticLayout: false,
			theme: editorTheme(),
			readOnly: props.readOnly,
			wrappingIndent: 'same',
			glyphMargin: false,
			lineNumbersMinChars: 2,
			lineDecorationsWidth: 4,
			showFoldingControls: 'always',
			renderLineHighlight: 'all',
			renderLineHighlightOnlyWhenFocus: true,
			guides: { bracketPairs: 'active', highlightActiveIndentation: true },
			stickyScroll: { enabled: true },
			scrollBeyondLastLine: false,
		});
		instance.onDidChangeModelContent(() => {
			// The server already removed the file signature. Any leading U+FEFF is text.
			const value = model?.getValue(undefined, true);
			if (value !== undefined && value !== props.modelValue) emit('update:modelValue', value);
		});
		layout();
	});

	watch(
		() => props.modelValue,
		(value) => {
			if (model && model.getValue(undefined, true) !== value) model.setValue(value);
		},
	);
	watch(
		() => [props.readOnly, props.label] as const,
		([readOnly, ariaLabel]) => instance?.updateOptions({ readOnly, ariaLabel }),
	);
	watch(() => [props.settings, props.scale], layout);
	watch(
		() => props.visible,
		(visible) => {
			if (visible) {
				void nextTick(layout);
			} else if (instance && !restore) {
				viewState.value = instance.saveViewState() ?? undefined;
				restore = true;
			}
		},
	);

	function openSearch(): void {
		instance?.focus();
		void instance?.getAction('actions.find')?.run();
	}

	defineExpose({ openSearch });

	onScopeDispose(() => {
		if (instance && !restore) viewState.value = instance.saveViewState() ?? undefined;
		instance?.dispose();
		model?.dispose();
	});
</script>

<template><div ref="host" class="file-code-editor" data-ui-selection="text" /></template>

<style scoped>
	.file-code-editor {
		min-width: 0;
		min-height: 0;
		overflow: hidden;
	}
</style>
