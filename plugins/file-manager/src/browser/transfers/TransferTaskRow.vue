<script setup lang="ts">
	import { computed, useId } from 'vue';
	import {
		Archive,
		Ban,
		CircleAlert,
		CircleCheck,
		CircleX,
		Copy,
		Download,
		FolderOutput,
		PackageOpen,
		SkipForward,
		TriangleAlert,
		Upload,
		X,
	} from '@lucide/vue';
	import { UiButton, UiProgress } from 'nexus-terminal/browser/ui';
	import { canCancelTransfer, isTransferFinished, type TransferTask } from '../../shared/workspace-transfer-types';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import TransferCancelAction from './TransferCancelAction.vue';
	import { hasTransferIssue, transferIssueReason, transferLabel } from './transfer-presentation';
	import { transferDisplayState, transferReadout } from './transfer-view';

	const props = defineProps<{
		task: TransferTask;
		sentBytes?: number;
		i18n: FileManagerI18n;
		members: readonly TransferTask[];
		hasConflict: boolean;
		timeFormat: Intl.DateTimeFormat;
	}>();
	const emit = defineEmits<{ details: [trigger: HTMLElement]; cancel: [tasks: TransferTask[]]; conflict: [] }>();
	const { t, n } = props.i18n;
	const label = computed(() => transferLabel(props.task, props.i18n));
	const kindId = useId();
	const summaryId = useId();
	const resultId = useId();
	const kindIcons = {
		upload: Upload,
		download: Download,
		copy: Copy,
		move: FolderOutput,
		compress: Archive,
		extract: PackageOpen,
	};
	const resultIcons = {
		completed: CircleCheck,
		partial: TriangleAlert,
		failed: CircleX,
		canceled: Ban,
		skipped: SkipForward,
		unknown: CircleAlert,
	};
	const finished = computed(() => isTransferFinished(props.task.state));
	const outcome = computed(() => transferDisplayState(props.task, props.members));
	const resultIcon = computed(() => resultIcons[outcome.value as keyof typeof resultIcons]);
	const kind = computed(() => t('transferCenter.kinds.' + props.task.kind));
	const state = computed(() => t('transferCenter.states.' + outcome.value));
	const resultHint = computed(() => {
		const issue = props.members.find(hasTransferIssue);
		return issue ? transferIssueReason(issue, props.i18n) : state.value;
	});
	const source = computed(() => props.task.source || t('transferCenter.local'));
	const destination = computed(() =>
		props.task.kind === 'copy' && props.members.length > 1
			? new Intl.ListFormat(props.i18n.language.value, { type: 'unit', style: 'short' }).format(
					props.members.map((member) => member.destination || t('transferCenter.local')),
				)
			: props.task.destination || t('transferCenter.local'),
	);
	const cancelable = computed(() => props.members.filter(canCancelTransfer));
	const readout = computed(() => transferReadout(props.task, props.i18n, props.sentBytes));
	const timestamp = computed(() => {
		const date = new Date(props.task.updatedAt);
		if (finished.value && Number.isFinite(date.getTime()))
			return { value: date.toISOString(), text: props.timeFormat.format(date) };
	});
</script>

<template>
	<article
		class="workspace-transfer-task"
		:data-kind="task.kind"
		:data-outcome="finished ? outcome : 'active'"
		:data-actions="(!finished && (cancelable.length || hasConflict)) || undefined"
	>
		<UiProgress
			v-if="readout.progressing"
			class="workspace-transfer-card-progress"
			:value="readout.percent"
			:label="t('transferCenter.progress', { name: label })"
			:data-indeterminate="readout.percent === undefined || undefined"
		/>
		<div class="workspace-transfer-card-content" :data-finished="finished || undefined">
			<button
				class="workspace-transfer-open"
				type="button"
				:aria-label="label"
				:aria-describedby="kindId + ' ' + summaryId + (finished ? ' ' + resultId : '')"
				@click="emit('details', $event.currentTarget as HTMLElement)"
			>
				<span :id="kindId" hidden>{{ kind }}</span>
				<span class="workspace-transfer-card-icon" :data-ui-tooltip="kind" aria-hidden="true">
					<component :is="kindIcons[task.kind]" :size="18" :stroke-width="1.8" />
				</span>
				<bdi class="workspace-transfer-card-name">{{ label }}</bdi>
				<span
					v-if="finished"
					:id="resultId"
					class="workspace-transfer-status workspace-transfer-card-result"
					:data-state="outcome"
					:data-ui-tooltip="resultHint"
					role="img"
					:aria-label="state"
				>
					<component :is="resultIcon" :size="17" :stroke-width="1.8" aria-hidden="true" />
				</span>
			</button>
			<div :id="summaryId" class="workspace-transfer-card-summary">
				<template v-if="finished">
					<time v-if="timestamp" :datetime="timestamp.value">{{ timestamp.text }}</time>
					<div class="workspace-transfer-card-route">
						<bdi>{{ source }}</bdi>
						<span class="workspace-transfer-route-connector">{{ t('transferCenter.to') }}</span>
						<bdi>{{ destination }}</bdi>
					</div>
				</template>
				<template v-else-if="readout.progressing">
					<span
						v-if="readout.percent !== undefined"
						class="workspace-transfer-card-percent"
						aria-hidden="true"
						>{{ n(readout.percent) }}%</span
					>
					<span v-if="readout.local">{{ t('transferCenter.localSent') }} {{ readout.local }}</span>
					<span v-if="readout.amount">{{
						readout.local ? t('transferCenter.remoteWritten') + ' ' + readout.amount : readout.amount
					}}</span>
					<span v-if="readout.rate">{{ readout.rate }}</span>
					<span v-if="readout.time">{{ readout.time }}</span>
				</template>
				<span v-else>{{ state }}</span>
			</div>
		</div>
		<div v-if="!finished && (hasConflict || cancelable.length)" class="workspace-transfer-card-actions">
			<UiButton
				v-if="hasConflict"
				class="workspace-transfer-cancel-button"
				appearance="ghost"
				icon-only
				:aria-label="t('transferCenter.issue')"
				@click="emit('conflict')"
			>
				<CircleAlert :size="15" aria-hidden="true" />
			</UiButton>
			<TransferCancelAction
				v-if="cancelable.length"
				:tasks="cancelable"
				:i18n="i18n"
				@confirm="emit('cancel', $event)"
			>
				<UiButton
					class="workspace-transfer-cancel-button"
					appearance="ghost"
					icon-only
					:aria-label="t('transferCenter.cancel')"
					:aria-description="label"
				>
					<X :size="15" aria-hidden="true" />
				</UiButton>
			</TransferCancelAction>
		</div>
	</article>
</template>

<style scoped>
	.workspace-transfer-task {
		--_task-tone: var(--ui-primary);
		--transfer-card-icon-size: 40px;
		--transfer-card-inset: 12px;
		position: relative;
		isolation: isolate;
		display: grid;
		min-block-size: 68px;
		min-inline-size: 0;
		grid-template-columns: var(--transfer-card-icon-size) minmax(0, 1fr);
		align-items: center;
		column-gap: 12px;
		padding: var(--transfer-card-inset);
		overflow: hidden;
		border: 1px solid
			light-dark(
				color-mix(in srgb, var(--_task-tone) 20%, var(--ui-border)),
				color-mix(in srgb, var(--_task-tone) 24%, var(--ui-border))
			);
		border-radius: 16px;
		background: linear-gradient(
			154deg,
			light-dark(
				color-mix(in srgb, var(--_task-tone) 5%, #ffffff),
				color-mix(in srgb, var(--_task-tone) 12%, #1f1c2e)
			),
			light-dark(
				color-mix(in srgb, var(--_task-tone) 10%, #ffffff),
				color-mix(in srgb, var(--_task-tone) 18%, #252136)
			)
		);
		box-shadow:
			0 5px 14px -8px light-dark(rgba(48, 36, 84, 0.16), rgba(0, 0, 0, 0.44)),
			0 1px 3px light-dark(rgba(48, 36, 84, 0.06), rgba(0, 0, 0, 0.24)),
			inset 0 1px 0 light-dark(rgba(255, 255, 255, 0.86), rgba(255, 255, 255, 0.08));
		transition:
			background-color var(--ui-motion-duration, 140ms) ease,
			border-color var(--ui-motion-duration, 140ms) ease,
			box-shadow var(--ui-motion-duration, 140ms) ease,
			transform var(--ui-motion-duration, 140ms) ease;
	}
	.workspace-transfer-task[data-kind='download'] {
		--_task-tone: var(--ui-app-cyan, #167b92);
	}
	.workspace-transfer-task:is([data-kind='copy'], [data-kind='move']) {
		--_task-tone: var(--ui-app-blue, #356cba);
	}
	.workspace-transfer-task:is([data-kind='compress'], [data-kind='extract']) {
		--_task-tone: var(--ui-app-amber, #946519);
	}
	.workspace-transfer-task[data-outcome='failed'] {
		--_task-tone: var(--ui-danger);
	}
	.workspace-transfer-task[data-outcome='completed'] {
		--_task-tone: var(--ui-success);
	}
	.workspace-transfer-task[data-actions] {
		grid-template-columns: var(--transfer-card-icon-size) minmax(0, 1fr) auto;
	}
	.workspace-transfer-task:has(.workspace-transfer-open:focus-visible) {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
	}
	@media (hover: hover) {
		.workspace-transfer-task:has(.workspace-transfer-open:hover) {
			transform: translateY(-1px);
			border-color: color-mix(in srgb, var(--_task-tone) 44%, var(--ui-border));
			box-shadow:
				0 8px 20px -8px light-dark(rgba(48, 36, 84, 0.22), rgba(0, 0, 0, 0.54)),
				0 2px 5px light-dark(rgba(48, 36, 84, 0.08), rgba(0, 0, 0, 0.3)),
				inset 0 1px 0 light-dark(rgba(255, 255, 255, 0.94), rgba(255, 255, 255, 0.12));
		}
	}
	.workspace-transfer-card-progress[data-ui='progress'] {
		--ui-progress-height: 100%;
		--ui-progress-color: color-mix(in srgb, var(--_task-tone) 13%, transparent);
		--ui-border: transparent;
		position: absolute;
		inset: 0;
		z-index: -1;
		border-radius: inherit;
		pointer-events: none;
	}
	.workspace-transfer-card-progress::-webkit-progress-value {
		border-radius: 0;
	}
	.workspace-transfer-card-progress::-moz-progress-bar {
		border-radius: 0;
	}
	.workspace-transfer-card-progress[data-indeterminate] {
		background: repeating-linear-gradient(
				-45deg,
				transparent 0 6px,
				color-mix(in srgb, var(--_task-tone) 28%, transparent) 6px 10px
			)
			bottom / 100% 3px no-repeat;
	}
	.workspace-transfer-card-icon {
		position: absolute;
		inset-block: 0;
		inset-inline-start: var(--transfer-card-inset);
		z-index: 1;
		display: grid;
		inline-size: var(--transfer-card-icon-size);
		block-size: var(--transfer-card-icon-size);
		place-items: center;
		margin-block: auto;
		border-radius: 12px;
		background: color-mix(in srgb, var(--_task-tone) 15%, light-dark(#ffffff, #242136));
		color: var(--_task-tone);
		box-shadow:
			inset 0 1px 0 light-dark(rgba(255, 255, 255, 0.72), rgba(255, 255, 255, 0.1)),
			inset 0 0 0 1px color-mix(in srgb, var(--_task-tone) 22%, transparent);
	}
	.workspace-transfer-card-content {
		display: grid;
		min-inline-size: 0;
		grid-column: 2;
		gap: 4px;
	}
	.workspace-transfer-card-content[data-finished] {
		padding-inline-end: 29px;
	}
	.workspace-transfer-open {
		display: flex;
		min-block-size: 22px;
		min-inline-size: 0;
		align-items: center;
		padding: 0;
		border: 0;
		background: transparent;
		color: var(--ui-text);
		font: inherit;
		font-size: 13.8px;
		font-weight: 610;
		letter-spacing: -0.01em;
		text-align: start;
		cursor: pointer;
	}
	.workspace-transfer-open::after {
		position: absolute;
		inset: 0;
		content: '';
	}
	.workspace-transfer-open:focus-visible {
		outline: none;
	}
	.workspace-transfer-card-name {
		min-inline-size: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-transfer-card-summary {
		display: flex;
		min-block-size: 18px;
		min-inline-size: 0;
		flex-wrap: wrap;
		align-items: center;
		gap: 3px 7px;
		color: var(--ui-muted);
		font-size: 11.8px;
		line-height: 17px;
		font-variant-numeric: tabular-nums;
	}
	.workspace-transfer-card-content[data-finished] .workspace-transfer-card-summary {
		flex-wrap: nowrap;
	}
	.workspace-transfer-card-summary > span,
	.workspace-transfer-card-summary time {
		white-space: nowrap;
	}
	.workspace-transfer-card-route {
		min-inline-size: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-transfer-route-connector {
		margin-inline: 4px;
		opacity: 0.72;
	}
	.workspace-transfer-card-percent {
		display: inline-flex;
		align-items: center;
		padding: 0 6px;
		border-radius: 999px;
		background: color-mix(in srgb, var(--_task-tone) 14%, transparent);
		color: var(--_task-tone);
		font-size: 11px;
		font-weight: 700;
	}
	.workspace-transfer-card-result {
		position: absolute;
		inset-block: 0;
		inset-inline-end: var(--transfer-card-inset);
		z-index: 1;
		display: grid;
		inline-size: 24px;
		block-size: 24px;
		place-items: center;
		margin-block: auto;
		border-radius: 999px;
		background: color-mix(in srgb, currentColor 12%, transparent);
	}
	.workspace-transfer-card-actions {
		z-index: 1;
		display: flex;
		align-items: center;
		gap: 4px;
	}
	@container transfer-panel (max-width: 360px) {
		.workspace-transfer-task {
			--transfer-card-icon-size: 40px;
			--transfer-card-inset: 9px;
			min-block-size: 64px;
			column-gap: 8px;
		}
		.workspace-transfer-card-summary {
			gap: 2px 6px;
			font-size: 11px;
		}
	}
	@container transfer-panel (max-width: 314px) {
		.workspace-transfer-task[data-actions] {
			grid-template-columns: var(--transfer-card-icon-size) minmax(0, 1fr);
		}
		.workspace-transfer-card-actions {
			position: absolute;
			inset-block-start: 6px;
			inset-inline-end: var(--transfer-card-inset);
		}
		.workspace-transfer-task[data-actions] .workspace-transfer-open {
			padding-inline-end: 38px;
		}
		.workspace-transfer-task[data-actions] .workspace-transfer-open:has(~ .workspace-transfer-card-summary) {
			min-block-size: 28px;
		}
		.workspace-transfer-task[data-actions]:has(.workspace-transfer-card-actions > [data-ui='button']:nth-child(2))
			.workspace-transfer-open {
			padding-inline-end: 72px;
		}
	}
</style>
