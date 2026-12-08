<script setup lang="ts">
	import { computed, ref, shallowRef, watch } from 'vue';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import type { TransferTask } from '../../shared/workspace-transfer-types';
	import TransferPopover from './TransferPopover.vue';

	const props = defineProps<{ tasks: readonly TransferTask[]; i18n: FileManagerI18n }>();
	const emit = defineEmits<{ confirm: [tasks: TransferTask[]] }>();
	const { t, n } = props.i18n;
	const open = ref(false);
	const ids = shallowRef(new Set<string>());
	const selected = computed(() => props.tasks.filter(({ id }) => ids.value.has(id)));

	watch(
		open,
		(visible) => {
			if (visible) ids.value = new Set(props.tasks.map(({ id }) => id));
		},
		{ flush: 'sync' },
	);

	function confirm() {
		open.value = false;
		emit('confirm', selected.value);
	}
</script>

<template>
	<TransferPopover
		v-model="open"
		:title="t('transferCenter.cancelTitle')"
		:description="t('transferCenter.cancelHint', { count: n(selected.length) })"
	>
		<template #trigger><slot /></template>
		<div class="workspace-transfer-cancel-actions">
			<UiButton density="compact" @click="open = false">{{ t('transferCenter.keep') }}</UiButton>
			<UiButton density="compact" tone="danger" :disabled="!selected.length" @click="confirm">{{
				t('transferCenter.cancel')
			}}</UiButton>
		</div>
	</TransferPopover>
</template>

<style scoped>
	:global(.workspace-transfer-popover:has(.workspace-transfer-cancel-actions)) {
		inline-size: 256px;
	}
	.workspace-transfer-cancel-actions {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 6px;
		margin-block-start: 2px;
	}
</style>
