<script setup lang="ts">
	import { computed, nextTick, onBeforeUnmount, onMounted, useTemplateRef } from 'vue';
	import Sortable from 'sortablejs';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import type { ToolbarLayout } from '../file-manager-api';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import { moveAction, type ToolbarAction } from './toolbar-order';

	const props = defineProps<{ actions: ToolbarAction[]; toolbar?: ToolbarLayout; i18n: FileManagerI18n }>();
	const emit = defineEmits<{ 'update:toolbar': [layout: ToolbarLayout] }>();
	const tools = useTemplateRef('tools');
	const visible = computed(() => props.actions.filter((action) => !action.hidden));
	const hidden = computed(() => new Set(props.toolbar?.hidden));
	let sortable: Sortable | undefined;

	function toggle(id: string) {
		const next = new Set(hidden.value);
		if (!next.delete(id)) next.add(id);
		emit('update:toolbar', { order: props.toolbar?.order ?? [], hidden: [...next] });
	}

	function label(action: ToolbarAction) {
		return props.i18n.t(hidden.value.has(action.id) ? 'showTool' : 'hideTool', { name: action.label });
	}

	function move(from: number, to: number) {
		const order = moveAction(props.actions, from, to);
		if (!order) return;
		emit('update:toolbar', { order, hidden: props.toolbar?.hidden ?? [] });
		void nextTick(() => tools.value?.querySelectorAll('button')[to]?.focus({ preventScroll: true }));
	}

	onMounted(() => {
		sortable = new Sortable(tools.value!, {
			direction: 'horizontal',
			draggable: '[data-action]',
			forceFallback: true,
			fallbackTolerance: 4,
			ghostClass: 'file-tool-target',

			onEnd({ item, from, oldIndex, newIndex }) {
				if (oldIndex === undefined || newIndex === undefined || oldIndex === newIndex) return;
				// Restore the DOM before Vue applies the caller's keyed order.
				item.remove();
				from.insertBefore(item, from.children.item(oldIndex));
				move(oldIndex, newIndex);
			},
		});
	});
	onBeforeUnmount(() => sortable?.destroy());
</script>

<template>
	<div ref="tools" class="workspace-file-tools" role="group" :aria-label="i18n.t('editToolbar')" @keydown.stop>
		<UiButton
			v-for="(action, index) in visible"
			:key="action.id"
			appearance="ghost"
			icon-only
			:data-action="action.id"
			:aria-label="label(action)"
			:title="label(action)"
			:data-hidden="hidden.has(action.id) || undefined"
			@click="toggle(action.id)"
			@keydown.left.prevent="move(index, index - 1)"
			@keydown.right.prevent="move(index, index + 1)"
		>
			<component :is="action.icon" :size="16" />
		</UiButton>
	</div>
</template>

<style scoped>
	.workspace-file-tools > [data-action] {
		--ui-button-background: color-mix(in srgb, var(--ui-primary) 8%, transparent);
		--ui-button-text: var(--ui-primary);
		cursor: grab;
		touch-action: none;
	}
	.workspace-file-tools > [data-hidden] {
		opacity: 0.48;
		border-style: dashed;
	}
	.workspace-file-tools > .file-tool-target {
		opacity: 0.35;
		outline: 1px dashed var(--ui-primary);
	}
</style>
