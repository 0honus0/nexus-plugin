<script setup lang="ts">
	import { ChevronDown, ChevronUp, CircleAlert, Search, X } from '@lucide/vue';
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { UiButton, UiInput } from 'nexus-terminal/browser/ui';
	import { localized } from '../../../../shared/browser/i18n/messages.js';
	import { messages } from './messages.js';

	const props = defineProps<{
		query: string;
		count: number;
		index: number;
		busy?: boolean;
		failed?: boolean;
		truncated?: boolean;
	}>();
	const emit = defineEmits<{ 'update:query': [query: string]; navigate: [direction: 1 | -1]; close: [] }>();
	const { locale } = useI18n({ useScope: 'global' });
	const copy = computed(() => localized(messages, locale.value));
	const field = ref<InstanceType<typeof UiInput>>();
	const status = computed(() => {
		if (props.busy || props.failed || !props.query.trim()) return '';
		if (!props.count) return copy.value.search.noResults;
		return props.index + 1 + ' / ' + props.count + (props.truncated ? '+' : '');
	});

	function focus() {
		field.value?.focus({ preventScroll: true });
	}

	function onKeydown(event: KeyboardEvent) {
		if (event.isComposing) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			emit('close');
		} else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
			event.preventDefault();
			if (props.count && !props.busy) emit('navigate', event.shiftKey ? -1 : 1);
		}
	}

	onMounted(focus);
	defineExpose({ focus });
</script>

<template>
	<div class="preview-search" role="search" :aria-label="copy.find" @keydown="onKeydown">
		<UiInput
			ref="field"
			:model-value="query"
			density="compact"
			:aria-label="copy.find"
			:placeholder="copy.find"
			autocomplete="off"
			@update:model-value="emit('update:query', $event)"
		>
			<template #leading><Search :size="14" aria-hidden="true" /></template>
		</UiInput>
		<div class="preview-search__actions">
			<span
				class="preview-search__status"
				role="status"
				:aria-label="busy ? copy.search.busy : failed ? copy.search.failed : undefined"
				:data-ui-tooltip="failed ? copy.search.failed : status || undefined"
			>
				<CircleAlert v-if="failed && !busy" :size="14" aria-hidden="true" />
				<template v-else>{{ status }}</template>
			</span>
			<UiButton
				appearance="ghost"
				density="compact"
				icon-only
				:aria-label="copy.search.previous"
				:title="copy.search.previous"
				:disabled="busy || count === 0"
				@click="emit('navigate', -1)"
				><ChevronUp :size="16"
			/></UiButton>
			<UiButton
				appearance="ghost"
				density="compact"
				icon-only
				:aria-label="copy.search.next"
				:title="copy.search.next"
				:loading="busy"
				loading-animation="spinner"
				:disabled="count === 0"
				@click="emit('navigate', 1)"
				><ChevronDown :size="16"
			/></UiButton>
			<UiButton
				appearance="ghost"
				density="compact"
				icon-only
				:aria-label="copy.search.close"
				:title="copy.search.close"
				@click="emit('close')"
				><X :size="16"
			/></UiButton>
		</div>
	</div>
</template>

<style scoped>
	.preview-search,
	.preview-search__actions {
		display: flex;
		align-items: center;
		min-width: 0;
		gap: 4px;
	}
	.preview-search {
		flex: 1 1 290px;
		padding: 3px 5px;
		max-width: 550px;
		--ui-input-height: 30px;
		--ui-button-height: 28px;
	}
	.preview-search > :first-child {
		flex: 1 1 auto;
	}
	.preview-search__actions {
		flex: none;
	}
	.preview-search__status {
		inline-size: 6rem;
		min-block-size: 16px;
		overflow: hidden;
		text-align: end;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--ui-muted);
		font-size: 12px;
		font-variant-numeric: tabular-nums;
	}
	.preview-search__status > svg {
		vertical-align: middle;
		color: var(--ui-danger);
	}
</style>
