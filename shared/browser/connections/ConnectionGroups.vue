<script setup lang="ts">
	import { ChevronRight } from '@lucide/vue';
	import { CollapsibleContent, CollapsibleRoot, CollapsibleTrigger } from 'reka-ui';
	import { computed, reactive, watch } from 'vue';

	const props = defineProps<{
		groups: ReadonlyMap<string, readonly unknown[]>;
		ungrouped: string;
		query: string;
		formatCount: (count: number) => string;
		keepOpen?: readonly string[];
	}>();
	const collapsed = reactive(new Set<string>());
	const searchCollapsed = reactive(new Set<string>());
	const activeCollapsed = computed(() => (props.query ? searchCollapsed : collapsed));
	watch(
		() => props.query,
		() => searchCollapsed.clear(),
	);

	function setOpen(tag: string, open: boolean): void {
		if (open) activeCollapsed.value.delete(tag);
		else activeCollapsed.value.add(tag);
	}
</script>

<template>
	<div class="connection-groups">
		<CollapsibleRoot
			v-for="[tag, items] in groups"
			:key="tag"
			class="connection-group"
			:open="keepOpen?.includes(tag) || !activeCollapsed.has(tag)"
			:disabled="keepOpen?.includes(tag)"
			@update:open="setOpen(tag, $event)"
		>
			<CollapsibleTrigger class="connection-group__heading">
				<ChevronRight :size="15" aria-hidden="true" />
				<span class="connection-group__label" :title="tag || ungrouped">{{ tag || ungrouped }}</span>
				<span class="connection-group__count">{{ formatCount(items.length) }}</span>
			</CollapsibleTrigger>
			<CollapsibleContent><slot :tag="tag" /></CollapsibleContent>
		</CollapsibleRoot>
	</div>
</template>

<style scoped>
	.connection-groups {
		display: grid;
		gap: 22px;
	}
	.connection-group {
		min-width: 0;
	}
	.connection-group__heading {
		display: flex;
		align-items: center;
		gap: 7px;
		width: 100%;
		min-height: 30px;
		padding: 4px 8px;
		border: 0;
		border-radius: 8px;
		background: transparent;
		color: var(--ui-text);
		font: inherit;
		font-size: 14px;
		font-weight: 650;
		text-align: start;
		cursor: pointer;
	}
	.connection-group__heading[data-state='open'] {
		margin-bottom: 6px;
	}
	.connection-group__heading:not(:disabled):hover {
		background: color-mix(in srgb, var(--ui-primary) 6%, transparent);
	}
	.connection-group__heading:disabled {
		cursor: default;
	}
	.connection-group__heading:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
	}
	.connection-group__heading > svg,
	.connection-group__count {
		flex: none;
		color: var(--ui-muted);
	}
	.connection-group__heading[data-state='open'] > svg {
		transform: rotate(90deg);
	}
	.connection-group__label {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.connection-group__count {
		font-size: 11px;
		font-weight: 500;
		font-variant-numeric: tabular-nums;
	}
	@container (max-width: 480px) {
		.connection-groups {
			gap: 18px;
		}
	}
</style>
