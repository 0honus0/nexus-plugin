<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { CircleAlert, X } from '@lucide/vue';
	import { UiButton, UiProgress, UiScrollArea } from 'nexus-terminal/browser/ui';
	import { canCancelTransfer, isTransferFinished, type TransferTask } from '../../shared/workspace-transfer-types';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import FileIcon from '../files/FileIcon.vue';
	import TransferCancelAction from './TransferCancelAction.vue';
	import TransferFileTree from './TransferFileTree.vue';
	import TransferReceiverStatus from './TransferReceiverStatus.vue';
	import TransferRoute from './TransferRoute.vue';
	import { transferLabel } from './transfer-presentation';
	import { transferDisplayState, transferFileTree, transferReadout, transferRoute } from './transfer-view';

	const props = defineProps<{
		task: TransferTask;
		sentBytes?: number;
		members: readonly TransferTask[];
		paths: readonly string[];
		i18n: FileManagerI18n;
		canRetry: (task: TransferTask) => boolean;
		hasConflict: boolean;
		timeFormat: Intl.DateTimeFormat;
		dayLabel: string;
	}>();
	const emit = defineEmits<{
		cancel: [tasks: TransferTask[]];
		retry: [tasks: TransferTask[]];
		overwrite: [tasks: TransferTask[]];
		trust: [task: TransferTask];
		conflict: [];
	}>();
	const { t, n } = props.i18n;
	const label = computed(() => transferLabel(props.task, props.i18n));
	const partialFallback = computed(() => props.task.fallback && props.members.some((member) => !member.fallback));
	const finished = computed(() => isTransferFinished(props.task.state));
	const cancelable = computed(() => props.members.filter(canCancelTransfer));
	const state = computed(() => transferDisplayState(props.task, props.members));
	const readout = computed(() => transferReadout(props.task, props.i18n, props.sentBytes));
	const route = computed(() => transferRoute(props.task, props.members, props.i18n));
	const timestamp = computed(() => {
		const date = new Date(props.task.updatedAt);
		if (finished.value && Number.isFinite(date.getTime()))
			return { value: date.toISOString(), text: props.timeFormat.format(date) };
	});
	const progressLabel = computed(() => t('transferCenter.progress', { name: label.value }));
	const pageSize = 32;
	const visibleCount = ref(pageSize);
	const files = computed(() => transferFileTree(props.paths, visibleCount.value, props.task, props.members));
	const showFiles = computed(() => props.paths.length > 1 || props.paths.some((path) => path.endsWith('/')));
	const fileCount = computed(() => props.paths.filter((path) => !path.endsWith('/')).length);
	const fileActions = computed(
		() =>
			new Map(
				(props.task.kind === 'upload' && props.members.length > 1 ? cancelable.value : [])
					.filter((member) => member.paths.length === 1)
					.map((member) => [member.paths[0], member]),
			),
	);
</script>

<template>
	<UiScrollArea
		class="workspace-transfer-detail"
		gutter="stable"
		:aria-label="t('transferCenter.detail')"
		tabindex="0"
	>
		<header class="workspace-transfer-summary">
			<div class="workspace-transfer-summary-heading">
				<span class="workspace-transfer-summary-icon">
					<FileIcon :name="label" :kind="showFiles ? 'directory' : 'file'" />
				</span>
				<div class="workspace-transfer-summary-name">
					<h3 dir="auto">{{ label }}</h3>
					<p>
						<span>{{ t('transferCenter.kinds.' + task.kind) }}</span>
						<span v-if="task.method"> · {{ t('transferCenter.methods.' + task.method) }}</span>
						<span v-if="!finished && !readout.progressing">
							· {{ t('transferCenter.states.' + state) }}</span
						>
						<span v-if="finished && readout.amount"> · {{ readout.amount }}</span>
					</p>
				</div>
				<div v-if="finished" class="workspace-transfer-summary-result">
					<span class="workspace-transfer-status" :data-state="state">{{
						t('transferCenter.states.' + state)
					}}</span>
					<time v-if="timestamp" :datetime="timestamp.value">{{
						[dayLabel, timestamp.text].filter(Boolean).join(' ')
					}}</time>
				</div>
				<div v-else-if="hasConflict || cancelable.length" class="workspace-transfer-detail-actions">
					<UiButton
						v-if="hasConflict"
						class="workspace-transfer-cancel-button"
						appearance="ghost"
						icon-only
						:aria-label="t('transferCenter.issue')"
						@click="emit('conflict')"
						><CircleAlert :size="15" aria-hidden="true"
					/></UiButton>
					<TransferCancelAction
						v-if="cancelable.length"
						:tasks="cancelable"
						:i18n="i18n"
						@confirm="emit('cancel', $event)"
					>
						<UiButton
							class="workspace-transfer-cancel-button workspace-transfer-detail-cancel"
							appearance="ghost"
							tone="danger"
							icon-only
							:aria-label="t('transferCenter.cancel')"
						>
							<X :size="15" aria-hidden="true" />
						</UiButton>
					</TransferCancelAction>
				</div>
			</div>
			<template v-if="readout.progressing">
				<div class="workspace-transfer-detail-progress">
					<UiProgress :value="readout.percent" :label="progressLabel" />
					<span
						v-if="readout.percent !== undefined"
						class="workspace-transfer-detail-percent"
						aria-hidden="true"
						>{{ n(readout.percent) }}%</span
					>
				</div>
				<dl v-if="readout.amount || readout.rate" class="workspace-transfer-detail-metrics">
					<div v-if="readout.local">
						<dt>{{ t('transferCenter.localSent') }}</dt>
						<dd>{{ readout.local }}</dd>
					</div>
					<div v-if="readout.amount">
						<dt>
							{{
								t(
									readout.archive
										? 'transferCenter.processed'
										: readout.local
											? 'transferCenter.remoteWritten'
											: 'transferCenter.sent',
								)
							}}
						</dt>
						<dd>{{ readout.amount }}</dd>
					</div>
					<div v-if="readout.rate">
						<dt>{{ t('transferCenter.speed') }}</dt>
						<dd>{{ readout.rate }}</dd>
					</div>
				</dl>
			</template>
		</header>

		<TransferRoute :source="route.source" :receivers="route.receivers" :i18n="i18n">
			<template #status="{ receiver }">
				<TransferReceiverStatus
					:receiver="receiver"
					:i18n="i18n"
					:can-retry="canRetry"
					@retry="emit('retry', $event)"
					@overwrite="emit('overwrite', $event)"
					@trust="emit('trust', $event)"
				/>
				<TransferCancelAction
					v-if="route.receivers.length > 1 && receiver.members.some(canCancelTransfer)"
					:tasks="receiver.members.filter(canCancelTransfer)"
					:i18n="i18n"
					@confirm="emit('cancel', $event)"
				>
					<UiButton
						class="workspace-transfer-cancel-button"
						appearance="ghost"
						icon-only
						:aria-label="t('transferCenter.cancel') + ' · ' + receiver.name"
					>
						<X :size="14" aria-hidden="true" />
					</UiButton>
				</TransferCancelAction>
			</template>
		</TransferRoute>

		<section
			v-if="showFiles && files.length"
			class="workspace-transfer-file-list"
			:aria-label="t('transferCenter.files')"
		>
			<header class="workspace-transfer-file-heading">
				<span>{{ t('sortName') }}</span>
				<span class="ui-count">{{ n(fileCount) }}</span>
			</header>
			<TransferFileTree :entries="files" :n="n">
				<template #action="{ path }">
					<TransferCancelAction
						v-if="fileActions.has(path)"
						:tasks="[fileActions.get(path)!]"
						:i18n="i18n"
						@confirm="emit('cancel', $event)"
					>
						<UiButton
							class="workspace-transfer-cancel-button"
							appearance="ghost"
							icon-only
							:aria-label="t('transferCenter.cancel') + ' · ' + path"
						>
							<X :size="14" aria-hidden="true" />
						</UiButton>
					</TransferCancelAction>
				</template>
			</TransferFileTree>
			<UiButton
				v-if="visibleCount < paths.length"
				density="compact"
				appearance="ghost"
				@click="visibleCount += pageSize"
				>{{ t('transferCenter.moreFiles') }}</UiButton
			>
		</section>
		<p v-if="task.fallback" class="workspace-transfer-detail-note">
			{{ t(partialFallback ? 'transferCenter.partialFallback' : 'transferCenter.fallback') }}
		</p>
	</UiScrollArea>
</template>

<style scoped>
	.workspace-transfer-detail {
		min-block-size: 0;
		padding: 10px var(--transfer-gutter) 16px;
	}

	.workspace-transfer-summary {
		display: grid;
		gap: 11px;
		margin-block-end: 12px;
		padding: 13px 14px;
		border: 1px solid color-mix(in srgb, var(--ui-primary) 18%, var(--ui-border));
		border-radius: 16px;
		background: linear-gradient(
			154deg,
			light-dark(
				color-mix(in srgb, var(--ui-primary) 6%, #ffffff),
				color-mix(in srgb, var(--ui-primary) 12%, #1f1c2e)
			),
			light-dark(
				color-mix(in srgb, var(--ui-primary) 11%, #ffffff),
				color-mix(in srgb, var(--ui-primary) 18%, #252136)
			)
		);
		box-shadow:
			0 6px 16px -10px light-dark(rgba(48, 36, 84, 0.16), rgba(0, 0, 0, 0.44)),
			inset 0 1px 0 light-dark(rgba(255, 255, 255, 0.88), rgba(255, 255, 255, 0.08));
	}

	.workspace-transfer-summary-heading {
		display: grid;
		grid-template-columns: 38px minmax(0, 1fr) auto;
		align-items: center;
		gap: 11px;
	}

	.workspace-transfer-summary-icon {
		display: grid;
		block-size: 38px;
		place-items: center;
		border-radius: 11px;
		background: color-mix(in srgb, var(--ui-primary) 13%, light-dark(#ffffff, #242136));
		box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-primary) 20%, transparent);
	}

	.workspace-transfer-summary-icon :deep(svg) {
		inline-size: 18px;
		block-size: 18px;
	}

	.workspace-transfer-summary-name {
		min-inline-size: 0;
		overflow-wrap: anywhere;
	}

	.workspace-transfer-summary-name h3 {
		margin: 0;
		font-size: 14.5px;
		font-weight: 640;
		line-height: 1.35;
	}

	.workspace-transfer-summary-name p {
		margin: 2px 0 0;
		color: var(--ui-muted);
		font-size: 11.5px;
		line-height: 16px;
	}

	.workspace-transfer-summary-result {
		display: grid;
		justify-items: end;
		gap: 3px;
		color: var(--ui-muted);
		font-size: 11px;
		font-variant-numeric: tabular-nums;
	}

	.workspace-transfer-summary-result .workspace-transfer-status {
		padding: 1px 8px;
		border-radius: 999px;
		background: color-mix(in srgb, currentColor 13%, transparent);
	}

	.workspace-transfer-detail-actions {
		display: flex;
		align-items: center;
		gap: 4px;
	}

	.workspace-transfer-detail-cancel[data-ui='button'] {
		--ui-button-height: 26px;
		--ui-button-radius: 999px;
		--ui-button-background: color-mix(in srgb, var(--ui-danger) 10%, transparent);
		--ui-button-text: var(--ui-danger);
	}

	.workspace-transfer-detail-progress {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		gap: 10px;
	}

	.workspace-transfer-detail-progress [data-ui='progress'] {
		--ui-progress-height: 8px;
	}

	.workspace-transfer-detail-percent {
		padding: 1px 7px;
		border-radius: 999px;
		background: color-mix(in srgb, var(--ui-primary) 14%, transparent);
		color: var(--ui-primary);
		font-size: 11.5px;
		font-weight: 700;
		font-variant-numeric: tabular-nums;
		line-height: 1.4;
	}

	.workspace-transfer-detail-metrics {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(92px, 1fr));
		gap: 6px;
		margin: 0;
		color: var(--ui-muted);
		font-size: 11px;
	}

	.workspace-transfer-detail-metrics > div {
		display: grid;
		gap: 2px;
		padding: 6px 9px;
		border-radius: 10px;
		background: light-dark(rgba(255, 255, 255, 0.72), rgba(255, 255, 255, 0.05));
		border: 1px solid color-mix(in srgb, var(--ui-border) 62%, transparent);
	}

	.workspace-transfer-detail-metrics dd {
		margin: 0;
		color: var(--ui-text);
		font-size: 12.5px;
		font-weight: 650;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}

	.workspace-transfer-file-list {
		--transfer-file-inset: 12px;
		margin-block-start: 12px;
		overflow: hidden;
		border: 1px solid color-mix(in srgb, var(--ui-primary) 14%, var(--ui-border));
		border-radius: 15px;
		background: light-dark(rgba(255, 255, 255, 0.78), rgba(255, 255, 255, 0.03));
	}

	.workspace-transfer-file-heading {
		display: flex;
		min-block-size: 34px;
		align-items: center;
		justify-content: space-between;
		padding-inline: var(--transfer-file-inset);
		background: light-dark(color-mix(in srgb, var(--ui-primary) 5%, #f4f6fc), rgba(255, 255, 255, 0.04));
		color: var(--ui-muted);
		font-size: 11.5px;
		font-weight: 600;
	}

	.workspace-transfer-file-list > [data-ui='button'] {
		display: flex;
		margin: 6px auto;
	}

	.workspace-transfer-detail-note {
		color: var(--ui-muted);
		font-size: 12px;
	}

	@media (pointer: coarse) {
		.workspace-transfer-detail-cancel[data-ui='button']::before {
			position: absolute;
			inset: -8px;
			content: '';
		}
	}
</style>
