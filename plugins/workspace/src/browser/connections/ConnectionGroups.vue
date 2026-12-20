<script setup lang="ts">
	import { ChevronDown } from '@lucide/vue';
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
				<span class="connection-group__label" :title="tag || ungrouped">{{ tag || ungrouped }}</span>
				<span class="connection-group__meta">
					<span class="ui-count">{{ formatCount(items.length) }}</span>
					<ChevronDown class="connection-group__chevron" :size="15" aria-hidden="true" />
				</span>
			</CollapsibleTrigger>
			<CollapsibleContent><slot :tag="tag" /></CollapsibleContent>
		</CollapsibleRoot>
	</div>
</template>

<style scoped>
	.connection-groups {
		display: grid;
		gap: 18px;
	}
	.connection-group {
		min-width: 0;
	}
	.connection-group__heading {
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
	.connection-group__heading[data-state='open'] {
		margin-bottom: 8px;
	}
	.connection-group__heading:not(:disabled):hover {
		background: color-mix(in srgb, var(--ui-primary) 7%, transparent);
	}
	.connection-group__heading:disabled {
		cursor: default;
	}
	.connection-group__heading:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
	}
	.connection-group__label {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.connection-group__meta {
		display: inline-flex;
		flex: none;
		align-items: center;
		gap: 6px;
		margin-inline-start: auto;
	}
	.connection-group__chevron {
		flex: none;
		color: var(--ui-muted);
		transition: transform var(--ui-motion-duration, 160ms) ease;
	}
	.connection-group__heading[data-state='closed'] .connection-group__chevron {
		transform: rotate(-90deg);
	}
	@container (max-width: 480px) {
		.connection-groups {
			gap: 14px;
		}
	}
</style>
