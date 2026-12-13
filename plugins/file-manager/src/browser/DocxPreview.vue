<script setup lang="ts">
	import { Search } from '@lucide/vue';
	import { useEventListener, useResizeObserver } from '@vueuse/core';
	import { computed, nextTick, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import { clearDocxMatches, highlightDocxMatches } from './docx-search.js';
	import { localized } from '../../../../shared/browser/i18n/messages.js';
	import { messages } from './messages.js';
	import PreviewSearchBar from './PreviewSearchBar.vue';

	const props = defineProps<{ html: string; title: string; scale: number; focused: boolean }>();
	const emit = defineEmits<{ resize: [width: number] }>();
	const { locale } = useI18n({ useScope: 'global' });
	const copy = computed(() => localized(messages, locale.value));
	const frame = ref<HTMLIFrameElement>();
	const viewport = ref<HTMLElement>();
	const frameDocument = shallowRef<Document>();
	const searchBar = ref<InstanceType<typeof PreviewSearchBar>>();
	const searchButton = ref<InstanceType<typeof UiButton>>();
	const searchOpen = ref(false);
	const query = ref('');
	const index = ref(-1);
	const matches = shallowRef<HTMLElement[][]>([]);
	const busy = ref(false);
	const searchFailed = ref(false);
	const truncated = ref(false);
	watch([() => props.scale, frameDocument], ([scale, document]) => {
		const paper = document?.querySelector<HTMLElement>('.docx-wrapper');
		if (paper) paper.style.zoom = String(scale);
	});

	useResizeObserver(viewport, ([entry]) => {
		if (entry?.contentRect.width) emit('resize', entry.contentRect.width);
	});

	function openSearch() {
		searchOpen.value = true;
		if (searchBar.value) searchBar.value.focus();
	}

	function closeSearch() {
		searchOpen.value = false;
		query.value = '';
		void nextTick(() => {
			const button = searchButton.value?.$el as HTMLElement | undefined;
			button?.focus({ preventScroll: true });
		});
	}

	function onShortcut(event: KeyboardEvent) {
		if (!props.focused || event.defaultPrevented || event.isComposing) return;
		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
			event.preventDefault();
			event.stopPropagation();
			openSearch();
		} else if (event.key === 'Escape' && searchOpen.value && event.currentTarget === frameDocument.value) {
			event.preventDefault();
			closeSearch();
		}
	}

	useEventListener(window, 'keydown', onShortcut, { capture: true });
	useEventListener(frameDocument, 'keydown', onShortcut, { capture: true });

	watch([query, frameDocument], async ([value, document], _, onCleanup) => {
		index.value = -1;
		matches.value = [];
		busy.value = false;
		searchFailed.value = false;
		truncated.value = false;
		if (!document) return;
		clearDocxMatches(document);
		const term = value.trim();
		if (!term) return;
		const controller = new AbortController();
		onCleanup(() => controller.abort());
		busy.value = true;
		try {
			const result = await highlightDocxMatches(document, term, controller.signal);
			if (controller.signal.aborted) return;
			matches.value = result.matches;
			truncated.value = result.truncated;
			if (matches.value.length) navigate(1);
		} catch {
			if (controller.signal.aborted) return;
			clearDocxMatches(document);
			searchFailed.value = true;
		} finally {
			if (!controller.signal.aborted) busy.value = false;
		}
	});

	function navigate(direction: 1 | -1) {
		const count = matches.value.length;
		if (!count) return;
		for (const mark of matches.value[index.value] ?? []) delete mark.dataset.active;
		index.value = (index.value + direction + count) % count;
		const active = matches.value[index.value];
		for (const mark of active) mark.dataset.active = '';
		revealMatch();
	}

	function revealMatch() {
		if (props.focused) matches.value[index.value]?.[0]?.scrollIntoView({ block: 'center', inline: 'nearest' });
	}
</script>

<template>
	<div class="docx-preview">
		<div class="docx-preview__tools">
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
			<UiButton
				v-else
				ref="searchButton"
				appearance="ghost"
				density="compact"
				icon-only
				:aria-label="copy.find"
				:title="copy.find"
				@click="openSearch"
				><Search :size="16"
			/></UiButton>
		</div>
		<div ref="viewport" class="docx-preview__viewport">
			<iframe
				ref="frame"
				:srcdoc="html"
				:data-loading="!frameDocument || undefined"
				:title="title"
				sandbox="allow-same-origin"
				referrerpolicy="no-referrer"
				@load="frameDocument = frame?.contentDocument ?? undefined"
			/>
		</div>
	</div>
</template>

<style scoped>
	.docx-preview {
		display: grid;
		grid-template-rows: auto minmax(0, 1fr);
		min-width: 0;
		min-height: 0;
	}
	.docx-preview__tools {
		display: flex;
		align-items: center;
		padding: 2px 6px;
		border-bottom: 1px solid var(--ui-border);
		background: var(--ui-surface);
	}
	.docx-preview__viewport {
		position: relative;
		min-width: 0;
		min-height: 0;
		overflow: hidden;
		background: color-mix(in srgb, var(--ui-text) 4%, var(--ui-surface));
	}
	.docx-preview__viewport > iframe {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		border: 0;
	}
	.docx-preview__viewport > iframe[data-loading] {
		visibility: hidden;
	}
</style>
