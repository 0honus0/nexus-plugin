<script setup lang="ts">
	import { useTemplateRef } from 'vue';
	import type {
		FileManagerListEmits,
		FileManagerListNavigation,
		FileManagerListProps,
		FileManagerListSlots,
	} from '@nexus-terminal/workspace/file-manager-api';

	defineProps<FileManagerListProps>();
	const emit = defineEmits<FileManagerListEmits>();
	defineSlots<FileManagerListSlots>();

	const viewport = useTemplateRef<HTMLElement>('viewport');

	defineExpose({
		get viewport() {
			return viewport.value;
		},

		focusEntry(index: number) {
			viewport.value?.querySelectorAll('button')[index]?.focus();
		},

		scrollToOffset(offset: number) {
			if (viewport.value) viewport.value.scrollTop = offset;
		},
	} satisfies FileManagerListNavigation);
</script>

<template>
	<div ref="viewport" tabindex="0" :aria-busy="busy" :style="fileScaleStyle">
		<button
			v-for="entry in entries"
			:key="entry.path"
			type="button"
			:data-file-path="entry.path"
			:aria-pressed="selectedPaths.has(entry.path)"
			:disabled="!enabled"
			@click="emit('select', entry, $event)"
			@dblclick="emit('open', entry, $event)"
			@keydown.enter="emit('enter', entry, $event)"
		>
			<slot name="icon" :entry="entry" />{{ displayName(entry) }}
		</button>
	</div>
</template>
