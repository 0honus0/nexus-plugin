<script setup lang="ts">
	import { useFileManagerServices } from '../file-manager-services.js';
	import { computed, nextTick, provide, ref, shallowRef, useId, useTemplateRef, watch } from 'vue';
	import { Archive, ArrowDownUp, ChevronLeft, LoaderCircle } from '@lucide/vue';
	import { UiButton, UiDialog, UiEmptyState, UiScrollArea, UiTransition } from 'nexus-terminal/browser/ui';
	import type { FileTransferCenterProps } from '../file-manager-api.js';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import { canCancelTransfer, isTransferFinished, type TransferTask } from '../../shared/workspace-transfer-types';
	import WorkspaceHostTrust from '../connections/SshHostTrust.vue';
	import TransferCancelAction from './TransferCancelAction.vue';
	import TransferTaskDetail from './TransferTaskDetail.vue';
	import TransferTaskRow from './TransferTaskRow.vue';
	import { transferPopoverKey } from './transfer-view';
	import type { WorkspaceTransfers } from './workspace-transfers';

	const UiTabs = useFileManagerServices().ui.getUiTabs();
	const props = defineProps<FileTransferCenterProps & { transfers: WorkspaceTransfers; i18n: FileManagerI18n }>();
	const { t } = props.i18n;
	const section = ref('active');
	const titleId = useId();
	const selectedKey = ref<string>();
	const detailTrigger = shallowRef<HTMLElement>();
	const back = useTemplateRef('back');
	const overwriting = ref<TransferTask[]>();
	const trusting = ref<TransferTask>();
	const confirming = ref(false);
	const conflictBatch = ref<string>();
	const applyRemaining = ref(false);
	const body = useTemplateRef<HTMLElement>('body');
	let closePopover: (() => void) | undefined;
	provide(transferPopoverKey, (close) => {
		closePopover?.();
		closePopover = close;
		return () => {
			if (closePopover === close) closePopover = undefined;
		};
	});
	const timeFormat = computed(
		() => new Intl.DateTimeFormat(props.i18n.language.value, { timeStyle: 'short', hourCycle: 'h23' }),
	);
	const dayFormat = computed(() => new Intl.DateTimeFormat(props.i18n.language.value, { dateStyle: 'medium' }));
	const active = props.transfers.activeGroups;
	const history = props.transfers.history;
	const options = computed(() => [
		{ value: 'active' as const, label: t('transferCenter.active') },
		{ value: 'history' as const, label: t('transferCenter.history') },
	]);

	const taskKey = (task: TransferTask) => task.batchId ?? task.id;

	const members = (task: TransferTask) => props.transfers.batches.value.membersById.get(taskKey(task)) ?? [task];

	function batch(key: string | undefined) {
		if (!key) return;
		return (
			active.value.find((task) => taskKey(task) === key) ?? history.value.find((task) => taskKey(task) === key)
		);
	}

	const selected = computed(() => batch(selectedKey.value));
	const title = computed(() => t(selected.value ? 'transferCenter.detail' : 'transferCenter.title'));
	const backLabel = computed(() => t('transferCenter.back', { tab: t('transferCenter.' + section.value) }));

	const activeGroup = computed(() => [{ key: 'active', label: '', tasks: active.value }]);
	const historyGroups = computed(() => {
		const groups = new Map<string, { key: string; label: string; tasks: TransferTask[] }>();
		for (const task of history.value) {
			const date = new Date(task.updatedAt);
			const key = date.toDateString();
			const group = groups.get(key);
			if (group) {
				group.tasks.push(task);
				continue;
			}
			groups.set(key, { key, label: dayLabel(date), tasks: [task] });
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
	const conflictTask = computed(
		() => conflict.value && props.transfers.tasks.value.find(({ id }) => id === conflict.value?.id),
	);
	watch(conflict, () => (applyRemaining.value = false), { flush: 'sync' });
	watch(
		() => props.transfers.uploadConflicts.value,
		(prompts, previous = []) => {
			if (!prompts.length) {
				conflictBatch.value = undefined;
				return;
			}
			// Keep an open decision stable. After dismissal only a new prompt
			// should reopen it, including another upload of the same path.
			if (conflict.value) return;
			const next = conflictBatch.value ? prompts[0] : prompts.find((item) => !previous.includes(item));
			if (!next) return;
			conflictBatch.value = next.batch.id;
			section.value = 'active';
			props.transfers.open.value = true;
			if (selected.value && !conflictsByBatch.value.has(taskKey(selected.value))) backToList();
		},
		{ immediate: true },
	);
	watch(props.transfers.open, (open) => {
		if (open) return;
		props.transfers.focusedBatch.value = undefined;
		conflictBatch.value = undefined;
		selectedKey.value = undefined;
		detailTrigger.value = undefined;
	});

	const focusedTask = computed(() => batch(props.transfers.focusedBatch.value));
	watch([props.transfers.focusedBatch, () => focusedTask.value?.state], ([batchId]) => {
		const task = focusedTask.value;
		if (!batchId || !task || !props.transfers.open.value) return;
		if (task.kind === 'upload') {
			section.value = 'active';
			selectedKey.value = undefined;
			detailTrigger.value = undefined;
			props.transfers.focusedBatch.value = undefined;
			return;
		}
		selectedKey.value = taskKey(task);
		section.value = isTransferFinished(task.state) ? 'history' : 'active';
		if (isTransferFinished(task.state)) props.transfers.focusedBatch.value = undefined;
	});

	const cancelable = computed(() => props.transfers.active.value.filter(canCancelTransfer));

	const retry = (tasks: TransferTask[], overwrite = false) =>
		Promise.all(tasks.map((task) => props.transfers.retry(task, overwrite)));

	function dayLabel(date: Date): string {
		if (!Number.isFinite(date.getTime())) return '';
		const today = new Date();
		const yesterday = new Date(today);
		yesterday.setDate(today.getDate() - 1);
		const key = date.toDateString();
		if (key === today.toDateString()) return t('transferCenter.today');
		if (key === yesterday.toDateString()) return t('transferCenter.yesterday');
		return dayFormat.value.format(date);
	}

	function activeTab() {
		return body.value?.querySelector<HTMLElement>('[role=tab][aria-selected=true]');
	}

	function showDetails(task: TransferTask, trigger: HTMLElement) {
		props.transfers.focusedBatch.value = undefined;
		detailTrigger.value = trigger;
		selectedKey.value = taskKey(task);
		void nextTick(() => back.value?.$el.focus({ preventScroll: true }));
	}

	function backToList() {
		props.transfers.focusedBatch.value = undefined;
		selectedKey.value = undefined;
		const trigger = detailTrigger.value;
		detailTrigger.value = undefined;
		void nextTick(() => {
			const target = trigger?.isConnected ? trigger : activeTab();
			target?.focus({ preventScroll: true });
		});
	}

	function escape(event: KeyboardEvent) {
		if (event.defaultPrevented) return;
		if (closePopover) {
			event.preventDefault();
			closePopover();
			return;
		}
		if (!selected.value) return;
		event.preventDefault();
		backToList();
	}

	watch(selected, (task, previous) => {
		if (!task && previous && selectedKey.value) backToList();
	});

	watch(
		() =>
			props.transfers.open.value ? (section.value === 'history' ? history.value.length : active.value.length) : 0,
		(count, previous) => {
			const focused = document.activeElement;
			if (count >= previous || !focused || !body.value?.contains(focused)) return;
			void nextTick(() => {
				if (!focused.isConnected || focused.matches(':disabled')) activeTab()?.focus({ preventScroll: true });
			});
		},
	);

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

	let touchY: number | undefined;

	function startSwipe(event: TouchEvent) {
		if (props.narrow && event.target instanceof Element && event.target.closest('[data-ui-part="dialog-header"]')) {
			touchY = event.touches[0]?.clientY;
		}
	}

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
		:title="title"
		:aria-labelledby="titleId"
		:close-label="t('transferCenter.hide')"
		:close-on-interact-outside="narrow"
		:transition-preset="narrow ? 'sheet' : undefined"
		class="workspace-transfer-center"
		:data-narrow="narrow"
		:data-detail="!!selected || undefined"
		@update:open="transfers.open.value = $event"
		@escape-key-down="escape"
		@touchstart.passive="startSwipe"
		@touchend.passive="finishSwipe"
		@touchcancel="touchY = undefined"
	>
		<template #title>
			<UiButton
				v-if="selected"
				ref="back"
				class="workspace-transfer-back"
				appearance="ghost"
				icon-only
				:aria-label="backLabel"
				@click="backToList"
			>
				<ChevronLeft :size="17" aria-hidden="true" />
			</UiButton>
			<LoaderCircle
				v-else-if="!transfers.connected.value"
				:size="18"
				class="file-catalog-connection-spinner"
				aria-hidden="true"
			/>
			<span :id="titleId">{{ title }}</span>
		</template>
		<template #body>
			<div ref="body" class="workspace-transfer-body" tabindex="-1" autofocus>
				<div v-show="!selected" class="workspace-transfer-list-view" :inert="!!selected">
					<TransferCancelAction
						v-if="section === 'active'"
						:tasks="cancelable"
						:i18n="i18n"
						@confirm="transfers.cancel($event)"
					>
						<UiButton
							class="workspace-transfer-bulk"
							appearance="tinted"
							density="compact"
							tone="danger"
							:disabled="!cancelable.length"
							:aria-label="t('transferCenter.cancelAll')"
						>
							{{ t('transferCenter.cancelAllShort') }}
						</UiButton>
					</TransferCancelAction>
					<UiButton
						v-else
						class="workspace-transfer-bulk"
						appearance="tinted"
						density="compact"
						tone="danger"
						:disabled="!history.length"
						:aria-label="t('transferCenter.clearHistory')"
						@click="transfers.clear()"
					>
						{{ t('transferCenter.clear') }}
					</UiButton>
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
								:aria-label="transfers.connected.value ? tab.label : t('transferCenter.reconnecting')"
							>
								<UiEmptyState
									v-if="
										transfers.connected.value && !(tab.value === 'active' ? active : history).length
									"
									:icon="tab.value === 'history' ? Archive : ArrowDownUp"
									:title="
										t(
											tab.value === 'active'
												? 'transferCenter.empty'
												: 'transferCenter.emptyHistory',
										)
									"
								/>
								<section
									v-for="group in tab.value === 'active' ? activeGroup : historyGroups"
									:key="group.key"
									class="workspace-transfer-group"
								>
									<h3 v-if="group.label" class="workspace-transfer-day">{{ group.label }}</h3>
									<TransferTaskRow
										v-for="task in group.tasks"
										:key="taskKey(task)"
										:task="task"
										:i18n="i18n"
										:members="members(task)"
										:sent-bytes="
											task.kind === 'upload' && task.state === 'transferring'
												? transfers.sentBytes(members(task))
												: undefined
										"
										:has-conflict="conflictsByBatch.has(taskKey(task))"
										:time-format="timeFormat"
										@details="showDetails(task, $event)"
										@conflict="conflictBatch = taskKey(task)"
										@cancel="transfers.cancel($event)"
									/>
								</section>
							</UiScrollArea>
						</template>
					</UiTabs>
				</div>
				<UiTransition preset="fade">
					<TransferTaskDetail
						v-if="selected"
						:key="taskKey(selected)"
						:task="selected"
						:members="members(selected)"
						:sent-bytes="
							selected.kind === 'upload' && selected.state === 'transferring'
								? transfers.sentBytes(members(selected))
								: undefined
						"
						:paths="transfers.pathsFor(selected)"
						:i18n="i18n"
						:can-retry="transfers.canRetry"
						:has-conflict="conflictsByBatch.has(taskKey(selected))"
						:time-format="timeFormat"
						:day-label="dayLabel(new Date(selected.updatedAt))"
						@cancel="transfers.cancel($event)"
						@retry="retry($event)"
						@overwrite="overwriting = $event"
						@trust="trusting = $event"
						@conflict="conflictBatch = taskKey(selected)"
					/>
				</UiTransition>
			</div>
		</template>
	</UiDialog>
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
	[data-ui='dialog'].workspace-transfer-center {
		--transfer-gutter: 16px;
		--transfer-hairline: color-mix(in srgb, var(--ui-primary) 12%, var(--ui-border));
		inset: auto 24px 24px auto;
		width: min(452px, calc(100vw - 32px));
		height: min(580px, calc(100dvh - 72px));
		max-height: none;
		transform: none;
		border-radius: 22px;
		font-size: 13px;
		box-shadow:
			0 22px 54px -18px light-dark(rgba(36, 28, 72, 0.28), rgba(0, 0, 0, 0.68)),
			0 4px 12px -2px light-dark(rgba(36, 28, 72, 0.08), rgba(0, 0, 0, 0.34));
	}
	.workspace-transfer-center[data-narrow='true'] {
		--transfer-gutter: clamp(10px, 4vw, 16px);
		inset: auto 0 0;
		width: 100%;
		height: min(78dvh, 710px);
		padding-bottom: env(safe-area-inset-bottom);
		border-bottom: 0;
		border-radius: 24px 24px 0 0;
	}
	.workspace-transfer-center[data-ui='dialog'] [data-ui-part='dialog-header'] {
		padding-inline: var(--transfer-gutter);
		border-bottom: 1px solid color-mix(in srgb, var(--ui-border) 58%, transparent);
	}
	.workspace-transfer-center[data-narrow='true'] [data-ui-part='dialog-header'] {
		touch-action: none;
	}
	.workspace-transfer-center [data-ui-part='dialog-title'] {
		display: flex;
		align-items: center;
		gap: 9px;
		font-size: 15.5px;
		font-weight: 650;
		letter-spacing: -0.015em;
	}
	.workspace-transfer-center[data-detail] [data-ui-part='dialog-header'] {
		background: transparent;
	}
	.workspace-transfer-center[data-detail] [data-ui-part='dialog-title'] {
		font-size: 14.5px;
		font-weight: 600;
	}
	.workspace-transfer-center[data-narrow='true']::before {
		position: absolute;
		inset: 5px auto auto 50%;
		z-index: 1;
		width: 34px;
		height: 3.5px;
		border-radius: 999px;
		background: color-mix(in srgb, var(--ui-muted) 42%, var(--ui-border));
		pointer-events: none;
		transform: translateX(-50%);
		content: '';
	}

	.workspace-transfer-center .workspace-transfer-back[data-ui='button'],
	.workspace-transfer-center [data-ui-part='dialog-close'] {
		--ui-button-radius: 999px;
		--ui-button-background: transparent;
		--ui-button-border: transparent;
	}

	.workspace-transfer-body,
	.workspace-transfer-list-view,
	.workspace-transfer-tabs,
	.workspace-transfer-tabs [data-ui-part='tabs-panels'],
	.workspace-transfer-tabs [data-ui-part='tabs-panel'][data-ui-active] {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
	}

	.workspace-transfer-body {
		--transfer-toolbar-height: 34px;
		container: transfer-panel / inline-size;
		position: relative;
		overflow: hidden;
	}
	.workspace-transfer-body:focus {
		outline: none;
	}

	.workspace-transfer-tabs [data-ui-part='tabs-list'] {
		flex: none;
		inline-size: fit-content;
		block-size: var(--transfer-toolbar-height);
		max-inline-size: calc(100% - var(--transfer-gutter) * 2 - 96px);
		gap: 3px;
		margin: 10px var(--transfer-gutter) 10px;
		padding: 3px;
		border: 1px solid color-mix(in srgb, var(--ui-primary) 14%, var(--ui-border));
		border-radius: 999px;
		background: light-dark(color-mix(in srgb, var(--ui-primary) 5%, #f1f3fa), rgba(255, 255, 255, 0.055));
	}

	.workspace-transfer-tabs [data-ui-part='tabs-trigger'] {
		min-block-size: 0;
		padding: 3px 12px;
		border-radius: 999px;
		background: transparent;
		color: var(--ui-muted);
		font-size: 12.5px;
		font-weight: 520;
		white-space: nowrap;
		transition:
			background-color var(--ui-motion-duration, 140ms) ease,
			color var(--ui-motion-duration, 140ms) ease,
			box-shadow var(--ui-motion-duration, 140ms) ease;
	}

	.workspace-transfer-tabs[data-ui='tabs'] [data-ui-part='tabs-trigger'][data-ui-active] {
		background: light-dark(#ffffff, #2c2840);
		color: var(--ui-primary);
		font-weight: 630;
		box-shadow:
			0 2px 8px -3px light-dark(rgba(48, 36, 84, 0.2), rgba(0, 0, 0, 0.48)),
			inset 0 1px 0 light-dark(rgba(255, 255, 255, 0.9), rgba(255, 255, 255, 0.09));
	}

	.workspace-transfer-bulk[data-ui='button'] {
		--ui-button-height: var(--transfer-toolbar-height);
		--ui-button-padding-inline: 12px;
		--ui-button-radius: 999px;
		--ui-button-font-size: 12px;
		--ui-button-font-weight: 580;
		--ui-button-disabled-border: color-mix(in srgb, var(--ui-border) 56%, transparent);
		--ui-button-disabled-background: transparent;
		position: absolute;
		inset-block-start: 10px;
		inset-inline-end: var(--transfer-gutter);
		z-index: 1;
		inline-size: auto;
	}

	.workspace-transfer-list {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-height: 0;
		gap: 12px;
		padding: 2px var(--transfer-gutter) 16px;
	}

	.workspace-transfer-list [data-ui='empty-state'] {
		margin: auto 0;
	}

	.workspace-transfer-group {
		display: grid;
		flex: none;
		gap: 9px;
		min-inline-size: 0;
	}

	.workspace-transfer-day {
		margin: 4px 4px 0;
		color: var(--ui-muted);
		font-size: 11.5px;
		font-weight: 620;
		letter-spacing: 0.01em;
	}

	.workspace-transfer-body > .workspace-transfer-detail {
		position: absolute;
		inset: 0;
	}

	.workspace-transfer-status {
		color: var(--ui-muted);
		font-family: inherit;
		font-size: 11.5px;
		font-weight: 600;
		line-height: 18px;
		white-space: nowrap;
	}

	.workspace-transfer-status[data-state='completed'] {
		color: var(--ui-success);
	}

	.workspace-transfer-status[data-state='failed'] {
		color: var(--ui-danger);
	}

	.workspace-transfer-status:is([data-state='partial'], [data-state='unknown'], [data-state='conflict']) {
		color: var(--ui-warning);
	}

	.workspace-transfer-cancel-button[data-ui='button'] {
		--ui-button-height: 28px;
		--ui-button-radius: 999px;
		--ui-button-text: var(--ui-muted);
		--ui-button-background: light-dark(rgba(48, 36, 84, 0.055), rgba(255, 255, 255, 0.07));
		--ui-button-hover-background: color-mix(in srgb, var(--ui-danger) 12%, transparent);
		--ui-button-active-background: color-mix(in srgb, var(--ui-danger) 18%, transparent);
	}

	.workspace-transfer-cancel-button[data-ui='button']:not(:disabled):is(:hover, :focus-visible) {
		--ui-button-text: var(--ui-danger);
	}

	@media (pointer: coarse) {
		.workspace-transfer-body {
			--transfer-toolbar-height: 44px;
		}

		.workspace-transfer-cancel-button[data-ui='button']::before {
			position: absolute;
			inset: -6px;
			content: '';
		}
	}

	.workspace-upload-conflict {
		display: grid;
		gap: 8px;
		margin: 0;
	}

	.workspace-upload-conflict > div {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 9px;
		padding: 10px 12px;
		border: 1px solid color-mix(in srgb, var(--ui-border) 72%, transparent);
		border-radius: 12px;
		background: light-dark(color-mix(in srgb, var(--ui-primary) 4%, #f8f9fd), rgba(255, 255, 255, 0.04));
		overflow-wrap: anywhere;
	}
	.workspace-upload-conflict dd {
		margin: 0;
		color: var(--ui-muted);
	}
	.workspace-upload-conflict dt {
		flex: none;
		font-weight: 560;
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
</style>
