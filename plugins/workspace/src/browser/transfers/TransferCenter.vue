<script setup lang="ts">
	import { computed, nextTick, ref, watch } from 'vue';
	import { Archive, ArrowDownUp, ChevronDown, Copy, Fingerprint, RotateCcw, Trash2, X } from '@lucide/vue';
	import { UiButton, UiDialog, UiEmptyState, UiScrollArea, UiTabs, type UiMenuItem } from 'nexus-terminal/browser/ui';
	import type { WorkspaceI18n } from '../workspace-i18n';
	import { canCancelTransfer, isTransferFinished, type TransferTask } from '../../shared/workspace-transfer-types';
	import WorkspaceHostTrust from '../WorkspaceHostTrust.vue';
	import TransferTaskRow from './TransferTaskRow.vue';
	import type { WorkspaceTransfers } from './workspace-transfers';

	const props = defineProps<{ transfers: WorkspaceTransfers; i18n: WorkspaceI18n; narrow: boolean }>();
	const { t, n } = props.i18n;
	const section = ref('active');
	const expanded = ref<string>();
	const canceling = ref<TransferTask[]>();
	const overwriting = ref<TransferTask[]>();
	const trusting = ref<TransferTask>();
	const confirming = ref(false);
	const conflict = props.transfers.uploadConflict;
	const applyRemaining = ref(false);
	watch(conflict, () => (applyRemaining.value = false), { flush: 'sync' });
	const body = ref<HTMLElement>();
	const dateFormat = computed(
		() => new Intl.DateTimeFormat(props.i18n.language.value, { dateStyle: 'medium', timeStyle: 'short' }),
	);
	const lists = computed(() => ({
		active: props.transfers.grouped.value.groups.filter((task) => !isTransferFinished(task.state)),
		history: props.transfers.history.value,
	}));
	const options = computed(() => [
		{ value: 'active' as const, label: t('transferCenter.active') },
		{ value: 'history' as const, label: t('transferCenter.history') },
	]);

	const members = (task: TransferTask) =>
		props.transfers.grouped.value.membersById.get(task.batchId ?? task.id) ?? [];

	const focusedTask = computed(() =>
		props.transfers.grouped.value.groups.find(({ batchId }) => batchId === props.transfers.focusedBatch.value),
	);
	watch([props.transfers.focusedBatch, () => focusedTask.value?.state], ([batchId]) => {
		const task = focusedTask.value;
		if (!batchId || !task || !props.transfers.open.value) return;
		expanded.value = task.id;
		section.value = isTransferFinished(task.state) ? 'history' : 'active';
		if (isTransferFinished(task.state)) props.transfers.focusedBatch.value = undefined;
	});

	const cancelable = computed(() => props.transfers.active.value.filter(canCancelTransfer));

	const retryable = (task: TransferTask) => props.transfers.canRetry(task) && !task.host;

	const replaceable = (task: TransferTask) => retryable(task) && task.error?.code === 'WORKSPACE_FILE_EXISTS';

	const retry = (tasks: TransferTask[], overwrite = false) =>
		Promise.all(tasks.map((task) => props.transfers.retry(task, overwrite)));

	function items(task: TransferTask): UiMenuItem[] {
		const children = members(task);
		return [
			{ id: 'details', label: t('transferCenter.details'), icon: ChevronDown },
			...(children.some(canCancelTransfer)
				? [{ id: 'cancel', label: t('transferCenter.cancel'), icon: X, tone: 'danger' as const }]
				: []),
			...(children.some(retryable) ? [{ id: 'retry', label: t('transferCenter.retry'), icon: RotateCcw }] : []),
			...(children.some(replaceable)
				? [{ id: 'overwrite', label: t('transferCenter.overwrite'), icon: Copy }]
				: []),
			...(children.length === 1 && children[0].host && props.transfers.canRetry(children[0])
				? [{ id: 'trust', label: t('transferCenter.verifyHost'), icon: Fingerprint }]
				: []),
		];
	}

	function toggleDetails(id: string) {
		expanded.value = expanded.value === id ? undefined : id;
	}

	function select(task: TransferTask, id: string) {
		if (id === 'details') toggleDetails(task.id);
		if (id === 'cancel') canceling.value = members(task).filter(canCancelTransfer);
		if (id === 'overwrite') overwriting.value = members(task).filter(replaceable);
		if (id === 'retry') void retry(members(task).filter(retryable));
		if (id === 'trust') trusting.value = members(task)[0];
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
			<ArrowDownUp :size="18" aria-hidden="true" />{{ t('transferCenter.title') }}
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
						<p
							v-if="!transfers.connected.value && lists[tab.value].length"
							class="workspace-transfer-connection"
							role="status"
						>
							{{ t('transferCenter.reconnecting') }}
						</p>
						<UiScrollArea class="workspace-transfer-list" gutter="stable">
							<UiEmptyState
								v-if="!lists[tab.value].length"
								:icon="tab.value === 'history' ? Archive : ArrowDownUp"
								:title="
									t(
										!transfers.connected.value
											? 'transferCenter.reconnecting'
											: tab.value === 'active'
												? 'transferCenter.empty'
												: 'transferCenter.emptyHistory',
									)
								"
							/>
							<TransferTaskRow
								v-for="task in lists[tab.value]"
								:key="task.id"
								:task="task"
								:i18n="i18n"
								:items="items(task)"
								:members="members(task)"
								:can-retry="transfers.canRetry"
								:expanded="expanded === task.id"
								:date-format="dateFormat"
								@details="toggleDetails(task.id)"
								@select="select(task, $event)"
								@cancel-member="canceling = [$event]"
								@retry-member="retry([$event])"
								@overwrite-member="overwriting = [$event]"
								@trust-member="trusting = $event"
							/>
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
		:open="!!conflict"
		:title="t('transferCenter.uploadConflict')"
		:close-label="t('close')"
		:show-close="false"
		:close-on-escape="false"
		:close-on-interact-outside="false"
	>
		<p>{{ t('transferCenter.uploadConflictHint', { name: conflict?.label ?? '' }) }}</p>
		<p class="workspace-upload-conflict-path">
			<code>{{ conflict?.path }}</code>
		</p>
		<label class="workspace-upload-conflict-apply">
			<input v-model="applyRemaining" type="checkbox" />
			{{ t('transferCenter.applyRemaining') }}
		</label>
		<template #footer>
			<UiButton appearance="ghost" @click="transfers.cancelUploadConflict(conflict!.id)">
				{{ t(conflict?.batch.tree ? 'transferCenter.cancel' : 'transferCenter.cancelFile') }}
			</UiButton>
			<UiButton @click="transfers.resolveUploadConflict(conflict!.id, 'skip', applyRemaining)">
				{{ t('transferCenter.skip') }}
			</UiButton>
			<UiButton
				tone="primary"
				@click="transfers.resolveUploadConflict(conflict!.id, 'overwrite', applyRemaining)"
			>
				{{ t('transferCenter.replace') }}
			</UiButton>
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
		inset: auto 0 0;
		width: 100%;
		height: min(78dvh, 710px);
		padding-bottom: env(safe-area-inset-bottom);
		border-bottom: 0;
		border-radius: 22px 22px 0 0;
	}
	.workspace-transfer-center > .ui-dialog__surface > .ui-dialog__header {
		padding: 11px var(--transfer-gutter);
	}
	.workspace-transfer-center[data-narrow='true'] > .ui-dialog__surface > .ui-dialog__header {
		padding-block-start: 22px;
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
		height: 20px;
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
	.workspace-transfer-connection {
		margin: 0 var(--transfer-gutter) 8px;
		color: var(--ui-muted);
		font-size: 12px;
	}
	.workspace-upload-conflict-path {
		overflow-wrap: anywhere;
		color: var(--ui-muted);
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
