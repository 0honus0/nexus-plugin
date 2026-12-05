<script setup lang="ts">
	import { computed, nextTick, ref, watch } from 'vue';
	import { Archive, ArrowDownUp, LoaderCircle, Trash2, X } from '@lucide/vue';
	import { UiButton, UiDialog, UiEmptyState, UiScrollArea, UiTabs } from 'nexus-terminal/browser/ui';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import FileIcon from '../files/FileIcon.vue';
	import { canCancelTransfer, isTransferFinished, type TransferTask } from '../../shared/workspace-transfer-types';
	import WorkspaceHostTrust from '../../../../../shared/browser/connections/SshHostTrust.vue';
	import TransferTaskRow from './TransferTaskRow.vue';
	import { hasTransferIssue, transferIssueReason } from './transfer-presentation';
	import type { WorkspaceTransfers } from './workspace-transfers';

	const props = defineProps<{ transfers: WorkspaceTransfers; i18n: FileManagerI18n; narrow: boolean }>();
	const { t, n } = props.i18n;
	const section = ref('active');
	const expanded = ref<string>();
	const canceling = ref<TransferTask[]>();
	const overwriting = ref<TransferTask[]>();
	const trusting = ref<TransferTask>();
	const confirming = ref(false);
	const inspecting = ref<string>();
	const conflictBatch = ref<string>();
	const applyRemaining = ref(false);
	const body = ref<HTMLElement>();
	const timeFormat = computed(
		() => new Intl.DateTimeFormat(props.i18n.language.value, { timeStyle: 'short', hourCycle: 'h23' }),
	);
	const dayFormat = computed(() => new Intl.DateTimeFormat(props.i18n.language.value, { dateStyle: 'medium' }));
	const lists = computed(() => ({
		active: props.transfers.grouped.value.groups.filter((task) => !isTransferFinished(task.state)),
		history: props.transfers.history.value,
	}));
	const options = computed(() => [
		{ value: 'active' as const, label: t('transferCenter.active') },
		{ value: 'history' as const, label: t('transferCenter.history') },
	]);

	const taskKey = (task: TransferTask) => task.batchId ?? task.id;

	const members = (task: TransferTask) => props.transfers.grouped.value.membersById.get(taskKey(task)) ?? [];

	const activeGroup = computed(() => [{ key: 'active', label: '', tasks: lists.value.active }]);
	const historyGroups = computed(() => {
		const today = new Date();
		const yesterday = new Date(today);
		yesterday.setDate(today.getDate() - 1);
		const todayKey = today.toDateString();
		const yesterdayKey = yesterday.toDateString();
		const groups = new Map<string, { key: string; label: string; tasks: TransferTask[] }>();
		for (const task of lists.value.history) {
			const date = new Date(task.updatedAt);
			const key = date.toDateString();
			const group = groups.get(key);
			if (group) {
				group.tasks.push(task);
				continue;
			}
			const label =
				key === todayKey
					? t('transferCenter.today')
					: key === yesterdayKey
						? t('transferCenter.yesterday')
						: Number.isFinite(date.getTime())
							? dayFormat.value.format(date)
							: '';
			groups.set(key, { key, label, tasks: [task] });
		}
		return [...groups.values()];
	});

	const conflictsByBatch = computed(() => {
		const conflicts = new Map<string, (typeof props.transfers.uploadConflicts.value)[number]>();
		for (const prompt of props.transfers.uploadConflicts.value) {
			if (!conflicts.has(prompt.batch.id)) conflicts.set(prompt.batch.id, prompt);
		}
		return conflicts;
	});
	const conflict = computed(() =>
		conflictBatch.value ? conflictsByBatch.value.get(conflictBatch.value) : undefined,
	);
	const conflictTask = computed(() => props.transfers.tasks.value.find(({ id }) => id === conflict.value?.id));
	const inspectedTask = computed(() =>
		props.transfers.grouped.value.groups.find((task) => taskKey(task) === inspecting.value),
	);
	const issueMembers = computed(() =>
		inspectedTask.value ? members(inspectedTask.value).filter(hasTransferIssue) : [],
	);

	watch(conflict, () => (applyRemaining.value = false), { flush: 'sync' });
	watch(
		() => props.transfers.uploadConflicts.value.length > 0,
		(waiting) => {
			if (!waiting) return;
			section.value = 'active';
			props.transfers.open.value = true;
		},
		{ immediate: true },
	);
	watch(props.transfers.open, (open) => {
		if (open) return;
		conflictBatch.value = undefined;
		inspecting.value = undefined;
	});

	const focusedTask = computed(() =>
		props.transfers.grouped.value.groups.find(({ batchId }) => batchId === props.transfers.focusedBatch.value),
	);
	watch([props.transfers.focusedBatch, () => focusedTask.value?.state], ([batchId]) => {
		const task = focusedTask.value;
		if (!batchId || !task || !props.transfers.open.value) return;
		expanded.value = taskKey(task);
		section.value = isTransferFinished(task.state) ? 'history' : 'active';
		if (isTransferFinished(task.state)) props.transfers.focusedBatch.value = undefined;
	});

	const cancelable = computed(() => props.transfers.active.value.filter(canCancelTransfer));

	const retryable = (task: TransferTask) => props.transfers.canRetry(task) && !task.host;

	const replaceable = (task: TransferTask) => retryable(task) && task.error?.code === 'WORKSPACE_FILE_EXISTS';

	const retryIssues = computed(() => issueMembers.value.filter(retryable));
	const overwriteIssues = computed(() => issueMembers.value.filter(replaceable));

	const retry = (tasks: TransferTask[], overwrite = false) =>
		Promise.all(tasks.map((task) => props.transfers.retry(task, overwrite)));

	function toggleDetails(task: TransferTask) {
		const key = taskKey(task);
		expanded.value = expanded.value === key ? undefined : key;
	}

	function showIssue(task: TransferTask) {
		const key = taskKey(task);
		if (conflictsByBatch.value.has(key)) conflictBatch.value = key;
		else inspecting.value = key;
	}

	function cancelTask(task: TransferTask) {
		const tasks = members(task).filter(canCancelTransfer);
		if (tasks.length) canceling.value = tasks;
	}

	function decideConflict(decision: 'skip' | 'overwrite') {
		const prompt = conflict.value;
		if (prompt) props.transfers.resolveUploadConflict(prompt.id, decision, applyRemaining.value);
	}

	async function confirmHost() {
		const task = trusting.value;
		if (!task?.host || confirming.value) return;
		confirming.value = true;
		try {
			await props.transfers.retry(task, false, task.host.fingerprint);
			trusting.value = undefined;
		} finally {
			confirming.value = false;
		}
	}

	watch(
		() => lists.value.history.length,
		(count) => {
			if (count || !body.value?.querySelector('.workspace-transfer-footer')?.contains(document.activeElement))
				return;
			void nextTick(() => {
				body.value?.querySelector<HTMLElement>('[role=tab][aria-selected=true]')?.focus();
			});
		},
	);

	let touchY: number | undefined;

	function finishSwipe(event: TouchEvent) {
		const end = event.changedTouches[0]?.clientY;
		if (touchY !== undefined && end !== undefined && end - touchY > 60) props.transfers.open.value = false;
		touchY = undefined;
	}
</script>
<template>
	<UiDialog
		:open="transfers.open.value"
		:modal="narrow"
		:resizable="!narrow"
		:title="t('transferCenter.title')"
		:close-label="t('transferCenter.hide')"
		:close-on-interact-outside="narrow"
		:transition-preset="narrow ? 'sheet' : undefined"
		class="workspace-transfer-center"
		:data-narrow="narrow"
		@update:open="transfers.open.value = $event"
	>
		<template #title>
			<LoaderCircle
				v-if="!transfers.connected.value"
				:size="18"
				class="workspace-connection-spinner"
				aria-hidden="true"
			/>
			<ArrowDownUp v-else :size="18" aria-hidden="true" />{{ t('transferCenter.title') }}
			<span
				v-if="section === 'active' && lists.active.length"
				class="workspace-transfer-count"
				aria-hidden="true"
				>{{ n(lists.active.length) }}</span
			>
		</template>
		<template #body>
			<div ref="body" class="workspace-transfer-body">
				<div
					v-if="narrow"
					class="workspace-transfer-handle"
					aria-hidden="true"
					@touchstart.passive="touchY = $event.touches[0]?.clientY"
					@touchend.passive="finishSwipe"
					@touchcancel="touchY = undefined"
				>
					<span />
				</div>
				<UiTabs
					v-model="section"
					:label="t('transferCenter.title')"
					:options="options"
					class="workspace-transfer-tabs"
				>
					<template v-for="tab in options" #[tab.value]>
						<UiScrollArea
							class="workspace-transfer-list"
							gutter="stable"
							:aria-busy="!transfers.connected.value"
							:aria-label="transfers.connected.value ? undefined : t('transferCenter.reconnecting')"
						>
							<UiEmptyState
								v-if="transfers.connected.value && !lists[tab.value].length"
								:icon="tab.value === 'history' ? Archive : ArrowDownUp"
								:title="
									t(tab.value === 'active' ? 'transferCenter.empty' : 'transferCenter.emptyHistory')
								"
							/>
							<template
								v-for="group in tab.value === 'active' ? activeGroup : historyGroups"
								:key="group.key"
							>
								<h3 v-if="group.label" class="workspace-transfer-day">{{ group.label }}</h3>
								<TransferTaskRow
									v-for="task in group.tasks"
									:key="taskKey(task)"
									:task="task"
									:i18n="i18n"
									:paths="transfers.pathsFor(task)"
									:members="members(task)"
									:has-issue="
										conflictsByBatch.has(taskKey(task)) || members(task).some(hasTransferIssue)
									"
									:can-retry="transfers.canRetry"
									:expanded="expanded === taskKey(task)"
									:time-format="timeFormat"
									@details="toggleDetails(task)"
									@issue="showIssue(task)"
									@cancel="cancelTask(task)"
									@cancel-member="canceling = [$event]"
									@retry-member="retry([$event])"
									@overwrite-member="overwriting = [$event]"
									@trust-member="trusting = $event"
								/>
							</template>
						</UiScrollArea>
						<footer v-if="tab.value === 'active' && cancelable.length" class="workspace-transfer-footer">
							<UiButton
								appearance="ghost"
								density="compact"
								tone="danger"
								@click="canceling = [...cancelable]"
							>
								<template #leading><X :size="14" aria-hidden="true" /></template>
								{{ t('transferCenter.cancelAll') }}
							</UiButton>
						</footer>
						<footer
							v-if="tab.value === 'history' && lists.history.length"
							class="workspace-transfer-footer"
						>
							<UiButton appearance="ghost" density="compact" @click="transfers.clear()">
								<template #leading><Trash2 :size="14" aria-hidden="true" /></template>
								{{ t('transferCenter.clear') }}
							</UiButton>
						</footer>
					</template>
				</UiTabs>
			</div>
		</template>
	</UiDialog>
	<UiDialog
		:open="!!canceling"
		:title="t('transferCenter.cancelTitle')"
		:description="t('transferCenter.cancelHint', { count: n(canceling?.length ?? 0) })"
		:close-label="t('close')"
		@update:open="!$event && (canceling = undefined)"
		><template #footer
			><UiButton @click="canceling = undefined">{{ t('transferCenter.keep') }}</UiButton
			><UiButton
				tone="danger"
				@click="
					transfers.cancel(canceling!);
					canceling = undefined;
				"
				>{{ t('transferCenter.cancel') }}</UiButton
			></template
		></UiDialog
	>
	<UiDialog
		:open="!!overwriting"
		:title="t('transferCenter.overwrite')"
		:description="t('filesMenu.overwriteHint')"
		:close-label="t('close')"
		@update:open="!$event && (overwriting = undefined)"
		><template #footer
			><UiButton @click="overwriting = undefined">{{ t('cancel') }}</UiButton
			><UiButton
				tone="danger"
				@click="
					retry(overwriting!, true);
					overwriting = undefined;
				"
				>{{ t('transferCenter.overwrite') }}</UiButton
			></template
		></UiDialog
	>
	<WorkspaceHostTrust
		:host="trusting?.host"
		:i18n="i18n"
		:busy="confirming"
		@cancel="trusting = undefined"
		@confirm="confirmHost"
	/>
	<UiDialog
		:open="issueMembers.length > 0"
		:title="t('transferCenter.issue')"
		:close-label="t('close')"
		@update:open="!$event && (inspecting = undefined)"
	>
		<ul class="workspace-transfer-issues">
			<li v-for="task in issueMembers" :key="task.id" class="workspace-transfer-issue-item">
				<span class="workspace-transfer-issue-icon"><FileIcon :name="task.label" kind="file" /></span>
				<div class="workspace-transfer-issue-content">
					<strong dir="auto">{{ task.label }}</strong>
					<p v-if="task.destination" class="workspace-transfer-issue-target">
						{{ t('transferCenter.to') }} <bdi>{{ task.destination }}</bdi>
					</p>
					<p class="workspace-transfer-issue-reason">{{ transferIssueReason(task, i18n) }}</p>
					<UiButton
						v-if="task.host && transfers.canRetry(task)"
						class="workspace-transfer-issue-verify"
						density="compact"
						@click="
							inspecting = undefined;
							trusting = task;
						"
						>{{ t('transferCenter.verifyHost') }}</UiButton
					>
				</div>
			</li>
		</ul>
		<template #footer>
			<UiButton
				v-if="overwriteIssues.length"
				@click="
					overwriting = overwriteIssues;
					inspecting = undefined;
				"
			>
				{{ t('transferCenter.overwrite') }}
			</UiButton>
			<UiButton
				v-if="retryIssues.length"
				tone="primary"
				@click="
					retry(retryIssues);
					inspecting = undefined;
				"
			>
				{{ t('transferCenter.retry') }}
			</UiButton>
			<UiButton v-if="!retryIssues.length" @click="inspecting = undefined">{{ t('close') }}</UiButton>
		</template>
	</UiDialog>
	<UiDialog
		:open="!!conflict"
		:title="t('transferCenter.uploadConflict')"
		:close-label="t('close')"
		@update:open="!$event && (conflictBatch = undefined)"
	>
		<dl class="workspace-upload-conflict">
			<div>
				<dt>{{ t('transferCenter.files') }}</dt>
				<dd>{{ conflict?.label }}</dd>
			</div>
			<div>
				<dt>{{ t('transferCenter.to') }}</dt>
				<dd>
					<strong v-if="conflictTask?.destination">{{ conflictTask.destination }}</strong>
					<code>{{ conflict?.path }}</code>
				</dd>
			</div>
		</dl>
		<label class="workspace-upload-conflict-apply">
			<input v-model="applyRemaining" type="checkbox" />
			{{ t('transferCenter.applyRemaining') }}
		</label>
		<template #footer>
			<UiButton @click="decideConflict('skip')">{{ t('transferCenter.skip') }}</UiButton>
			<UiButton tone="primary" @click="decideConflict('overwrite')">{{ t('transferCenter.replace') }}</UiButton>
		</template>
	</UiDialog>
</template>

<style>
	.ui-dialog.workspace-transfer-center {
		--transfer-gutter: 16px;
		inset: auto 24px 24px auto;
		width: min(444px, calc(100vw - 32px));
		height: min(566px, calc(100dvh - 72px));
		max-height: none;
		transform: none;
		border-radius: 20px;
		font-size: 13px;
	}
	.workspace-transfer-center[data-narrow='true'] {
		--transfer-gutter: clamp(10px, 4vw, 16px);
		--transfer-handle-height: 17px;
		inset: auto 0 0;
		width: 100%;
		height: min(78dvh, 710px);
		padding-bottom: env(safe-area-inset-bottom);
		border-bottom: 0;
		border-radius: 22px 22px 0 0;
	}
	.workspace-transfer-center > .ui-dialog__surface > .ui-dialog__header {
		padding: 7px var(--transfer-gutter);
	}
	.workspace-transfer-center[data-narrow='true'] > .ui-dialog__surface > .ui-dialog__header {
		padding-block-start: var(--transfer-handle-height);
	}
	.workspace-transfer-center .ui-dialog__title {
		display: flex;
		align-items: center;
		gap: 9px;
		font-size: 16px;
	}
	.workspace-transfer-handle {
		position: absolute;
		inset: 0 0 auto;
		display: grid;
		place-items: center;
		height: var(--transfer-handle-height);
		touch-action: none;
	}
	.workspace-transfer-handle span {
		width: 32px;
		height: 4px;
		border-radius: 999px;
		background: color-mix(in srgb, var(--ui-muted) 45%, var(--ui-border));
	}
	.workspace-transfer-count {
		padding: 1px 6px;
		border-radius: 6px;
		background: color-mix(in srgb, var(--ui-primary) 12%, transparent);
		color: var(--ui-primary);
		font-size: 11px;
		font-weight: 620;
		font-variant-numeric: tabular-nums;
	}
	.workspace-transfer-body,
	.workspace-transfer-tabs,
	.workspace-transfer-tabs > .ui-tabs__panels,
	.workspace-transfer-tabs .ui-tabs__panel[data-state='active'] {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
	}
	.workspace-transfer-body {
		container: transfer-panel / inline-size;
	}
	.workspace-transfer-tabs > .ui-tabs__list {
		flex: none;
		margin: 11px var(--transfer-gutter) 10px;
	}
	.workspace-transfer-tabs .ui-tabs__trigger {
		min-height: 33px;
		padding-block: 6px;
	}
	.workspace-transfer-list {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-height: 0;
		gap: 8px;
		padding: 1px var(--transfer-gutter) 12px;
	}
	.workspace-transfer-list .ui-empty-state {
		margin: auto 0;
	}
	.workspace-transfer-day {
		margin: 3px 2px 0;
		color: var(--ui-muted);
		font-size: 12px;
		font-weight: 540;
	}
	.workspace-transfer-issues,
	.workspace-upload-conflict {
		display: grid;
		gap: 8px;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.workspace-transfer-issue-item {
		display: grid;
		grid-template-columns: 32px minmax(0, 1fr);
		align-items: start;
		gap: 10px;
		padding: 11px;
		border: 1px solid color-mix(in srgb, var(--ui-border) 64%, transparent);
		border-radius: 12px;
		background: color-mix(in srgb, var(--ui-text) 3%, var(--ui-surface));
		font-size: 13px;
		line-height: 1.5;
		overflow-wrap: anywhere;
		user-select: text;
	}
	.workspace-transfer-issue-icon {
		display: grid;
		place-items: center;
		block-size: 32px;
		border-radius: 9px;
		background: color-mix(in srgb, var(--ui-text) 6%, var(--ui-surface));
		color: var(--ui-muted);
	}
	.workspace-transfer-issue-content strong {
		display: block;
		font-size: 14px;
		font-weight: 600;
		white-space: pre-wrap;
	}
	.workspace-transfer-issue-target {
		margin: 2px 0 0;
		color: var(--ui-muted);
		font-size: 12px;
	}
	.workspace-transfer-issue-reason {
		margin: 7px 0 0;
	}
	.workspace-transfer-issue-verify {
		margin-block-start: 8px;
	}
	.workspace-upload-conflict > div {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 9px;
		padding: 9px 11px;
		border-radius: 9px;
		background: color-mix(in srgb, var(--ui-text) 5%, var(--ui-surface));
		overflow-wrap: anywhere;
	}
	.workspace-upload-conflict dd {
		margin: 0;
		color: var(--ui-muted);
	}
	.workspace-upload-conflict dt {
		flex: none;
	}
	.workspace-upload-conflict dd {
		min-width: 0;
		text-align: end;
	}
	.workspace-upload-conflict strong,
	.workspace-upload-conflict code {
		display: block;
	}
	.workspace-upload-conflict code {
		font-size: 12px;
	}
	.workspace-upload-conflict-apply {
		display: flex;
		align-items: start;
		gap: 8px;
		margin-block-start: 12px;
	}
	.workspace-transfer-footer {
		display: flex;
		flex: none;
		justify-content: flex-end;
		align-items: center;
		padding: 6px var(--transfer-gutter);
		border-top: 1px solid color-mix(in srgb, var(--ui-border) 70%, transparent);
	}
	.workspace-transfer-action-icon {
		position: relative;
		display: inline-flex;
	}
	.workspace-transfer-action-icon small {
		position: absolute;
		top: -6px;
		right: -7px;
		min-width: 12px;
		height: 12px;
		padding: 0 2px;
		display: grid;
		place-items: center;
		background: var(--ui-primary);
		color: var(--ui-primary-text);
		border-radius: 5px;
		font-size: 8px;
		line-height: 1;
	}
</style>
