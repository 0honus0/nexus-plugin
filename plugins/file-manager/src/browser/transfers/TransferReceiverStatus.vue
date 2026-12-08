<script setup lang="ts">
	import { computed, nextTick, ref, useTemplateRef } from 'vue';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import type { TransferTask } from '../../shared/workspace-transfer-types';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import { hasTransferIssue, transferIssueReason } from './transfer-presentation';
	import type { TransferReceiver } from './transfer-view';
	import TransferPopover from './TransferPopover.vue';

	const props = defineProps<{
		receiver: TransferReceiver;
		i18n: FileManagerI18n;
		canRetry: (task: TransferTask) => boolean;
	}>();
	const emit = defineEmits<{
		retry: [tasks: TransferTask[]];
		overwrite: [tasks: TransferTask[]];
		trust: [task: TransferTask];
	}>();
	const { t } = props.i18n;
	const open = ref(false);
	const status = useTemplateRef<HTMLElement>('status');
	const issues = computed(() =>
		props.receiver.members.filter(
			(member) => hasTransferIssue(member) || (member.state === 'canceled' && props.canRetry(member)),
		),
	);
	const label = computed(() =>
		props.receiver.state ? t('transferCenter.states.' + props.receiver.state) : t('transferCenter.issue'),
	);

	const reason = (member: TransferTask) =>
		hasTransferIssue(member) ? transferIssueReason(member, props.i18n) : undefined;

	const description = computed(() => (issues.value.length === 1 ? reason(issues.value[0]) : undefined));

	function act(task: TransferTask, action: 'retry' | 'overwrite' | 'trust') {
		open.value = false;
		if (action === 'trust') emit('trust', task);
		else if (action === 'overwrite') emit('overwrite', [task]);
		else {
			emit('retry', [task]);
			void nextTick(() => status.value?.focus({ preventScroll: true }));
		}
	}
</script>

<template>
	<TransferPopover v-if="issues.length" v-model="open" :title="receiver.name" :description="description">
		<template #trigger>
			<button
				ref="status"
				type="button"
				class="workspace-transfer-status workspace-transfer-status-trigger"
				:data-state="receiver.state"
				:data-ui-tooltip="t('transferCenter.issue')"
				:aria-label="label + ' · ' + receiver.name"
			>
				{{ label }}
			</button>
		</template>
		<div v-for="issue in issues" :key="issue.id" class="workspace-transfer-receiver-issue">
			<template v-if="issues.length > 1">
				<bdi class="workspace-transfer-issue-name">{{ issue.label }}</bdi>
				<p v-if="reason(issue)">{{ reason(issue) }}</p>
			</template>
			<div v-if="canRetry(issue)" class="workspace-transfer-issue-actions">
				<UiButton v-if="issue.host" density="compact" @click="act(issue, 'trust')">{{
					t('transferCenter.verifyHost')
				}}</UiButton>
				<template v-else>
					<UiButton
						v-if="issue.error?.code === 'WORKSPACE_FILE_EXISTS'"
						density="compact"
						@click="act(issue, 'overwrite')"
						>{{ t('transferCenter.overwrite') }}</UiButton
					>
					<UiButton density="compact" @click="act(issue, 'retry')">{{ t('transferCenter.retry') }}</UiButton>
				</template>
			</div>
		</div>
	</TransferPopover>
	<span
		v-else-if="receiver.state"
		ref="status"
		class="workspace-transfer-status"
		:data-state="receiver.state"
		tabindex="-1"
		>{{ label }}</span
	>
</template>

<style scoped>
	.workspace-transfer-status-trigger {
		position: relative;
		padding: 0;
		border: 0;
		border-radius: 3px;
		background: transparent;
		text-decoration: underline dotted;
		text-underline-offset: 3px;
		cursor: pointer;
	}
	.workspace-transfer-status-trigger::before {
		position: absolute;
		inset: -4px;
		content: '';
	}
	.workspace-transfer-status-trigger:is(:hover, [aria-expanded='true']) {
		text-decoration-style: solid;
	}
	.workspace-transfer-receiver-issue {
		display: grid;
		gap: 4px;
	}
	.workspace-transfer-issue-name {
		font-weight: 560;
		overflow-wrap: anywhere;
	}
	.workspace-transfer-issue-actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: 4px;
	}
</style>
