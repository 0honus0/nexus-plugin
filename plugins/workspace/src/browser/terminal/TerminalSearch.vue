<script setup lang="ts">
	import { ChevronDown, ChevronUp, Search, X } from '@lucide/vue';
	import type { ISearchOptions, ISearchResultChangeEvent, SearchAddon } from '@xterm/addon-search';
	import { UiButton, UiInput } from 'nexus-terminal/browser/ui';
	import { computed, nextTick, onScopeDispose, ref, shallowRef, useId, watch } from 'vue';
	import type { WorkspaceI18n } from '../workspace-i18n';
	import { isTerminalFindShortcut } from './terminal-search';

	const props = defineProps<{
		addon: SearchAddon;
		active: boolean;
		compact: boolean;
		triggerTarget?: HTMLElement;
		i18n: WorkspaceI18n;
		highlightLimit: number;
	}>();
	const emit = defineEmits<{ clearSelection: []; focusTerminal: []; revealMatch: [] }>();
	const panelId = useId();
	const panel = ref<HTMLElement>();
	const trigger = ref<InstanceType<typeof UiButton>>();
	const field = ref<InstanceType<typeof UiInput>>();
	const visible = ref(false);
	const query = ref('');
	const results = shallowRef<ISearchResultChangeEvent>();
	let fromTerminal = false;
	const options: ISearchOptions = {
		decorations: {
			matchBorder: '#bd8000',
			activeMatchBorder: '#ffb100',
			matchOverviewRuler: '#bd8000',
			activeMatchColorOverviewRuler: '#ffb100',
		},
	};
	const subscription = props.addon.onDidChangeResults((value) => {
		if (visible.value && query.value) results.value = value;
	});
	onScopeDispose(() => subscription.dispose());

	const resultLabel = computed(() => {
		const { i18n, highlightLimit } = props;
		if (!results.value || !query.value) return '';
		const { resultIndex, resultCount } = results.value;
		if (!resultCount) return i18n.t('terminalSearch.noMatches');
		const count = i18n.n(resultCount);
		if (resultCount >= highlightLimit) return i18n.t('terminalSearch.matchLimit', { count });
		if (resultIndex < 0) return i18n.t('terminalSearch.matches', { count });
		return i18n.t('terminalSearch.position', { index: i18n.n(resultIndex + 1), count });
	});

	const counter = computed(() => {
		if (!results.value || !query.value) return '';
		const { resultIndex, resultCount } = results.value;
		const count = props.i18n.n(resultCount);
		if (resultCount >= props.highlightLimit) return count + '+';
		if (resultIndex < 0 || !resultCount) return count;
		return props.i18n.n(resultIndex + 1) + ' / ' + count;
	});

	function clear(): void {
		props.addon.clearDecorations();
		emit('clearSelection');
		results.value = undefined;
	}

	function find(direction: 'next' | 'previous' | 'incremental'): void {
		if (!visible.value || !props.active) return;
		if (!query.value) return clear();
		const found =
			direction === 'previous'
				? props.addon.findPrevious(query.value, options)
				: props.addon.findNext(query.value, { ...options, incremental: direction === 'incremental' });
		if (found) emit('revealMatch');
	}

	function open(terminalShortcut = false): void {
		if (!props.active || !panel.value) return;
		if (!visible.value) {
			fromTerminal = terminalShortcut;
			visible.value = true;
			// Unhide before focusing so the focus call stays in the touch activation.
			panel.value.hidden = false;
		}
		field.value?.focus({ preventScroll: true });
		field.value?.select();
	}

	function close(): void {
		if (!visible.value) return;
		visible.value = false;
		query.value = '';
		clear();
		if (!props.active) return;
		if (fromTerminal) emit('focusTerminal');
		else void nextTick(() => !visible.value && props.active && trigger.value?.$el.focus({ preventScroll: true }));
	}

	function handlePanelKey(event: KeyboardEvent): void {
		if (event.isComposing || event.defaultPrevented) return;
		if (event.key === 'Escape') close();
		else if (isTerminalFindShortcut(event)) open();
		else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
			find(event.shiftKey ? 'previous' : 'next');
		} else return;
		event.preventDefault();
		event.stopPropagation();
	}

	watch(query, () => find('incremental'));
	watch(
		() => props.active,
		(active) => {
			// The pane stays mounted across tab and layout changes. Only explicit dismissal resets search.
			if (active && visible.value && query.value) emit('revealMatch');
		},
	);
	defineExpose({ open, visible });
</script>

<template>
	<div v-show="active" class="workspace-terminal-search" :data-open="visible || undefined">
		<Teleport v-if="!compact || triggerTarget" :to="triggerTarget" :disabled="!triggerTarget">
			<UiButton
				v-show="active && (!visible || !!triggerTarget)"
				ref="trigger"
				class="workspace-search-trigger"
				:appearance="triggerTarget ? 'ghost' : 'soft'"
				density="compact"
				icon-only
				:aria-controls="panelId"
				:aria-expanded="visible"
				aria-keyshortcuts="Control+F Meta+F"
				:aria-label="i18n.t('terminalSearch.open')"
				:title="i18n.t('terminalSearch.open')"
				@click="open()"
				><Search :size="16"
			/></UiButton>
		</Teleport>
		<div
			:id="panelId"
			ref="panel"
			:hidden="!visible"
			class="workspace-terminal-search__panel"
			role="search"
			:aria-label="i18n.t('terminalSearch.open')"
			@keydown="handlePanelKey"
		>
			<UiInput
				ref="field"
				v-model="query"
				density="compact"
				type="search"
				enterkeyhint="search"
				inputmode="search"
				autocomplete="off"
				spellcheck="false"
				:aria-label="i18n.t('terminalSearch.query')"
				:placeholder="i18n.t('terminalSearch.query')"
			>
				<template #leading><Search :size="14" aria-hidden="true" /></template>
				<template #trailing>
					<span
						class="workspace-terminal-search__status"
						role="status"
						:aria-label="resultLabel"
						:data-ui-tooltip="resultLabel"
						:data-empty="results?.resultCount === 0 || undefined"
						>{{ counter }}</span
					>
				</template>
			</UiInput>
			<div class="workspace-terminal-search__actions">
				<div class="workspace-terminal-search__steps">
					<UiButton
						appearance="ghost"
						icon-only
						:disabled="!query"
						:aria-label="i18n.t('terminalSearch.previous')"
						:title="i18n.t('terminalSearch.previous')"
						@click="find('previous')"
						><ChevronUp :size="16"
					/></UiButton>
					<UiButton
						appearance="ghost"
						icon-only
						:disabled="!query"
						:aria-label="i18n.t('terminalSearch.next')"
						:title="i18n.t('terminalSearch.next')"
						@click="find('next')"
						><ChevronDown :size="16"
					/></UiButton>
				</div>
				<UiButton
					appearance="ghost"
					icon-only
					:aria-label="i18n.t('terminalSearch.close')"
					:title="i18n.t('terminalSearch.close')"
					@click="close()"
					><X :size="16"
				/></UiButton>
			</div>
		</div>
	</div>
</template>

<style scoped>
	.workspace-terminal-search {
		position: absolute;
		z-index: 5;
		inset: 6px 15px auto auto;
		max-width: calc(100% - 23px);
	}
	.workspace-terminal-search__panel {
		width: 350px;
		max-width: 100%;
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		gap: 4px;
		padding: 4px;
		border: 1px solid var(--ui-border);
		border-radius: 10px;
		background: var(--ui-surface);
		box-shadow: 0 5px 16px #0003;
	}
	.workspace-terminal-search__panel[hidden] {
		display: none;
	}
	.workspace-terminal-search__actions {
		display: flex;
		align-items: center;
		gap: 3px;
	}
	.workspace-terminal-search__steps {
		display: flex;
		align-items: center;
		border: 1px solid var(--ui-border);
		border-radius: 7px;
		background: color-mix(in srgb, var(--ui-text) 4%, var(--ui-surface));
	}
	.workspace-terminal-search__actions :deep([data-ui='button']) {
		--ui-button-height: 32px;
		--ui-button-radius: 6px;
	}
	.workspace-terminal-search__panel :deep([data-ui='input']) {
		--ui-input-height: 34px;
		--ui-control-padding-inline: 7px;
		--ui-control-gap: 5px;
		--ui-control-radius: 7px;
	}
	.workspace-terminal-search__panel :deep(input::-webkit-search-cancel-button) {
		appearance: none;
	}
	.workspace-terminal-search__status {
		max-inline-size: min(86px, 27cqw);
		overflow: hidden;
		font-size: 11px;
		font-variant-numeric: tabular-nums;
		color: var(--ui-muted);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-terminal-search__status:empty {
		display: none;
	}
	@container workspace-terminal (max-width: 520px) {
		.workspace-terminal-search[data-open] {
			/* Reserve space above the scrollback so the first matching row can remain visible. */
			position: relative;
			inset: auto;
			flex: none;
			max-width: none;
			padding: 4px 6px;
		}
		.workspace-terminal-search__panel {
			width: 100%;
			box-shadow: none;
		}
	}
	@media (pointer: coarse) {
		.workspace-terminal-search__actions :deep([data-ui='button']) {
			--ui-button-height: 36px;
		}
		.workspace-terminal-search__panel :deep([data-ui='input']) {
			--ui-input-height: 38px;
		}
	}
</style>
