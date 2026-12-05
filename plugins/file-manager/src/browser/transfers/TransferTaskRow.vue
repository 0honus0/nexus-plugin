<script setup lang="ts">
	import { computed, ref, useId } from 'vue';
	import {
		Archive,
		ChevronDown,
		CircleAlert,
		CircleCheck,
		CircleMinus,
		Copy,
		File,
		FileArchive,
		Fingerprint,
		Folder,
		PackageOpen,
		RotateCcw,
		SkipForward,
		X,
	} from '@lucide/vue';
	import { UiButton, UiTransition } from 'nexus-terminal/browser/ui';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import FileIcon from '../files/FileIcon.vue';
	import { canCancelTransfer, isTransferFinished, type TransferTask } from '../../shared/workspace-transfer-types';
	import { transferIssueReason, transferPaths } from './transfer-presentation';

	const props = defineProps<{
		task: TransferTask;
		i18n: FileManagerI18n;
		members: TransferTask[];
		paths: readonly string[];
		hasIssue: boolean;
		canRetry: (task: TransferTask) => boolean;
		expanded: boolean;
		timeFormat: Intl.DateTimeFormat;
	}>();
	const emit = defineEmits<{
		details: [];
		issue: [];
		cancel: [];
		cancelMember: [task: TransferTask];
		retryMember: [task: TransferTask];
		overwriteMember: [task: TransferTask];
		trustMember: [task: TransferTask];
	}>();
	const { t, n } = props.i18n;
	const detailsId = useId();
	const nameId = detailsId + '-name';
	const pageSize = 32;
	const visibleCount = ref(pageSize);
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];

	function unitIndex(value: number) {
		return Math.max(0, Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10)));
	}

	function reading(value: number, index: number) {
		return n(Math.round((value / 1024 ** index) * 10) / 10);
	}

	const local = computed(() => t('transferCenter.local'));
	const source = computed(() => props.task.source || local.value);
	const destination = computed(() => {
		const count = props.members.length;
		return props.task.kind === 'copy' && props.task.batchId && count > 1
			? t('transferCenter.destinations', { count: n(count) })
			: props.task.destination || local.value;
	});
	const sameSession = computed(() => {
		const { kind, batchId, sessionIds } = props.task;
		// Saved-server sends retain only the source file session.
		return (
			kind === 'compress' ||
			kind === 'extract' ||
			((kind === 'copy' || kind === 'move') && !batchId && sessionIds.length === 1)
		);
	});
	const finished = computed(() => isTransferFinished(props.task.state));
	const historyRoute = computed(() => {
		if (!finished.value || !props.expanded) return;
		const { from, to } = transferPaths(props.task, props.i18n);
		return [
			{ key: 'from', host: source.value, path: from },
			{ key: 'to', host: destination.value, path: to },
		];
	});
	const visibleFiles = computed(() =>
		props.paths.slice(0, visibleCount.value).map((path) => {
			const lastCharacter = path.endsWith('/') ? path.length - 2 : path.length - 1;
			const nameStart = finished.value && lastCharacter >= 0 ? path.lastIndexOf('/', lastCharacter) + 1 : 0;
			return { path, name: path.slice(nameStart), directory: path.slice(0, nameStart) };
		}),
	);
	const cancelable = computed(() => props.members.some(canCancelTransfer));
	const progressing = computed(() => props.task.state === 'transferring');
	const kind = computed(() => t('transferCenter.kinds.' + props.task.kind));
	const state = computed(() => t('transferCenter.states.' + props.task.state));
	const icon = computed(() => {
		const { kind, label } = props.task;
		if (kind === 'compress') return Archive;
		if (kind === 'extract') return PackageOpen;
		if (/\.(zip|tar|gz|bz2|xz|7z|rar)$/iu.test(label)) return FileArchive;
		return props.paths.length > props.task.paths.length ? Folder : File;
	});
	const resultIcon = computed(() => {
		if (props.task.state === 'completed') return CircleCheck;
		return props.task.state === 'skipped' ? SkipForward : CircleMinus;
	});
	const percent = computed(() => {
		const { totalBytes, bytes } = props.task;
		return totalBytes ? Math.min(99, Math.floor((bytes / totalBytes) * 100)) : undefined;
	});
	const progressLabel = computed(() => t('transferCenter.progress', { name: props.task.label }));
	const timestamp = computed(() => {
		if (!finished.value) return;
		const date = new Date(props.task.updatedAt);
		if (Number.isFinite(date.getTime())) return { value: date.toISOString(), label: props.timeFormat.format(date) };
	});
	const amount = computed(() => {
		const { bytes, totalBytes } = props.task;
		if (!progressing.value && bytes === 0 && props.task.state !== 'completed') return;
		const index = unitIndex(Math.max(bytes, totalBytes ?? 0));
		return {
			sent: reading(bytes, index),
			total: totalBytes === null || finished.value ? undefined : reading(totalBytes, index),
			unit: units[index],
		};
	});
	const rate = computed(() => {
		const { speed } = props.task;
		if (!progressing.value || speed <= 0) return;
		const index = unitIndex(speed);
		return { value: reading(speed, index), unit: units[index] + '/s' };
	});
	const remaining = computed(() => {
		const { totalBytes, bytes, speed } = props.task;
		if (!rate.value || totalBytes === null || totalBytes <= bytes) return '';
		const seconds = (totalBytes - bytes) / speed;
		if (!Number.isFinite(seconds)) return '';
		if (seconds < 60) return t('transferCenter.remaining', { seconds: n(Math.ceil(seconds)) });
		if (seconds < 3600) return t('transferCenter.remainingMinutes', { minutes: n(Math.ceil(seconds / 60)) });
		return t('transferCenter.remainingHours', { hours: n(Math.ceil(seconds / 3600)) });
	});

	function memberLabel(member: TransferTask) {
		return member.kind === 'upload' ? member.label : member.destination || local.value;
	}
</script>

<template>
	<article
		class="workspace-transfer-task"
		:data-state="task.state"
		:data-kind="task.kind"
		:data-finished="finished"
		:aria-labelledby="nameId"
	>
		<div class="workspace-transfer-task-head">
			<div
				v-if="progressing"
				class="workspace-transfer-icon workspace-transfer-ring"
				:data-indeterminate="percent === undefined"
				:style="{ '--transfer-percent': (percent ?? 30) + '%' }"
				role="progressbar"
				:aria-label="progressLabel"
				:aria-valuenow="percent"
				:aria-valuemin="0"
				:aria-valuemax="100"
			>
				<span v-if="percent !== undefined" class="workspace-transfer-percent" aria-hidden="true">
					{{ n(percent) }}<span>%</span>
				</span>
				<component :is="icon" v-else :size="18" aria-hidden="true" />
			</div>
			<span v-else class="workspace-transfer-icon" role="img" :aria-label="kind">
				<component :is="icon" :size="19" aria-hidden="true" />
			</span>

			<div class="workspace-transfer-task-title">
				<button
					:id="nameId"
					class="workspace-transfer-toggle"
					type="button"
					:aria-label="task.label"
					:data-ui-tooltip="finished ? undefined : task.label"
					:aria-expanded="expanded"
					:aria-controls="detailsId"
					@click="emit('details')"
				>
					<span class="workspace-transfer-name">
						<strong dir="auto">{{ task.label }}</strong>
						<ChevronDown v-if="!finished" :size="13" aria-hidden="true" />
					</span>
					<span v-if="!finished || !expanded" class="workspace-transfer-route">
						<bdi v-if="sameSession" :title="source">{{ source }}</bdi>
						<template v-else>
							<span
								><span>{{ t('transferCenter.from') }}</span
								><bdi :title="source">{{ source }}</bdi></span
							>
							<span
								><span>{{ t('transferCenter.to') }}</span
								><bdi :title="destination">{{ destination }}</bdi></span
							>
						</template>
					</span>
				</button>
				<p v-if="!finished && task.state !== 'queued' && (amount || rate)" class="workspace-transfer-stats">
					<span v-if="amount" class="workspace-transfer-amount">
						<strong>{{ amount.sent }}</strong>
						<template v-if="amount.total !== undefined">
							/ <strong>{{ amount.total }}</strong></template
						>
						{{ amount.unit }}
					</span>
					<span v-if="rate" class="workspace-transfer-rate">
						<span
							><strong>{{ rate.value }}</strong> {{ rate.unit }}</span
						>
						<span v-if="remaining">{{ remaining }}</span>
					</span>
				</p>
			</div>

			<div v-if="finished" class="workspace-transfer-history-meta">
				<UiButton
					v-if="hasIssue"
					class="workspace-transfer-action workspace-transfer-issue"
					density="compact"
					appearance="ghost"
					icon-only
					:aria-label="t('transferCenter.issue')"
					aria-haspopup="dialog"
					@click="emit('issue')"
					><CircleAlert :size="16" aria-hidden="true"
				/></UiButton>
				<span v-else class="workspace-transfer-result" role="img" :aria-label="state" :data-ui-tooltip="state"
					><component :is="resultIcon" :size="16" aria-hidden="true"
				/></span>
				<time v-if="timestamp" :datetime="timestamp.value">{{ timestamp.label }}</time>
			</div>
			<div v-else class="workspace-transfer-actions">
				<UiButton
					v-if="hasIssue"
					class="workspace-transfer-action workspace-transfer-issue"
					density="compact"
					appearance="ghost"
					icon-only
					:aria-label="t('transferCenter.issue')"
					aria-haspopup="dialog"
					@click="emit('issue')"
					><CircleAlert :size="17" aria-hidden="true"
				/></UiButton>
				<span v-else-if="!progressing" class="workspace-transfer-state">{{ state }}</span>
				<UiButton
					v-if="cancelable"
					class="workspace-transfer-action"
					density="compact"
					appearance="ghost"
					icon-only
					:aria-label="t('transferCenter.cancel')"
					@click="emit('cancel')"
					><X :size="15" aria-hidden="true"
				/></UiButton>
			</div>
		</div>

		<div :id="detailsId">
			<UiTransition preset="fade">
				<div v-if="expanded" class="workspace-transfer-details">
					<dl v-if="historyRoute" class="workspace-transfer-detail-route">
						<template v-for="endpoint in historyRoute" :key="endpoint.key">
							<dt>{{ t('transferCenter.' + endpoint.key) }}</dt>
							<dd>
								<bdi class="workspace-transfer-detail-host">{{ endpoint.host }}</bdi>
								<bdi v-if="endpoint.path" class="workspace-transfer-detail-path">{{
									endpoint.path
								}}</bdi>
							</dd>
						</template>
					</dl>
					<div v-if="paths.length && (!finished || paths.length > 1)">
						<p class="workspace-transfer-files-count">
							{{ t('transferCenter.entries', { count: n(paths.length) }) }}
						</p>
						<ul class="workspace-transfer-paths" :aria-label="t('transferCenter.files')">
							<li v-for="file in visibleFiles" :key="file.path">
								<FileIcon
									v-if="finished"
									class="workspace-transfer-file-icon"
									:name="file.name"
									:kind="file.path.endsWith('/') ? 'directory' : 'file'"
								/>
								<File v-else :size="13" aria-hidden="true" />
								<div class="workspace-transfer-file">
									<span class="workspace-transfer-file-name" dir="auto">{{ file.name }}</span>
									<span v-if="file.directory" class="workspace-transfer-file-directory" dir="auto">{{
										file.directory
									}}</span>
								</div>
							</li>
						</ul>
						<UiButton
							v-if="visibleCount < paths.length"
							density="compact"
							appearance="ghost"
							@click="visibleCount += pageSize"
							>{{ t('transferCenter.moreFiles') }}</UiButton
						>
					</div>

					<ul
						v-if="members.length > 1"
						class="workspace-transfer-members"
						:aria-label="t('transferCenter.results')"
					>
						<li v-for="member in members" :key="member.id" :data-state="member.state">
							<div class="workspace-transfer-member-status">
								<strong>{{ memberLabel(member) }}</strong>
								<span>
									{{ t('transferCenter.states.' + member.state) }}
									<template v-if="member.method">
										· {{ t('transferCenter.methods.' + member.method) }}</template
									>
								</span>
								<span v-if="member.state === 'failed' && member.error">{{
									transferIssueReason(member, i18n)
								}}</span>
							</div>
							<UiButton
								v-if="canCancelTransfer(member)"
								appearance="ghost"
								density="compact"
								icon-only
								:aria-label="t('transferCenter.cancel') + ' · ' + memberLabel(member)"
								@click="emit('cancelMember', member)"
								><X :size="15" aria-hidden="true"
							/></UiButton>
							<UiButton
								v-if="canRetry(member) && member.host"
								appearance="ghost"
								density="compact"
								icon-only
								:aria-label="t('transferCenter.verifyHost') + ' · ' + memberLabel(member)"
								@click="emit('trustMember', member)"
								><Fingerprint :size="15" aria-hidden="true"
							/></UiButton>
							<template v-else-if="canRetry(member)">
								<UiButton
									appearance="ghost"
									density="compact"
									icon-only
									:aria-label="t('transferCenter.retry') + ' · ' + memberLabel(member)"
									@click="emit('retryMember', member)"
									><RotateCcw :size="15" aria-hidden="true"
								/></UiButton>
								<UiButton
									v-if="member.error?.code === 'WORKSPACE_FILE_EXISTS'"
									appearance="ghost"
									density="compact"
									icon-only
									:aria-label="t('transferCenter.overwrite') + ' · ' + memberLabel(member)"
									@click="emit('overwriteMember', member)"
									><Copy :size="15" aria-hidden="true"
								/></UiButton>
							</template>
						</li>
					</ul>
					<dl class="workspace-transfer-detail-fields">
						<div v-if="!finished">
							<dt>{{ t('transferCenter.to') }}</dt>
							<dd>{{ task.destinationPath || destination }}</dd>
						</div>
						<div v-if="task.method">
							<dt>{{ t('transferCenter.method') }}</dt>
							<dd>{{ t('transferCenter.methods.' + task.method) }}</dd>
						</div>
						<div v-if="finished && amount">
							<dt>{{ t('transferCenter.size') }}</dt>
							<dd>{{ amount.sent }} {{ amount.unit }}</dd>
						</div>
						<div v-if="task.currentFile && task.currentFile !== task.label">
							<dt>{{ t('transferCenter.currentFile') }}</dt>
							<dd>{{ task.currentFile }}</dd>
						</div>
					</dl>
					<p v-if="task.fallback" class="workspace-transfer-detail-note">
						{{ t('transferCenter.fallback') }}
					</p>
					<UiButton
						v-if="task.state === 'canceled' && members.length === 1 && canRetry(task)"
						appearance="ghost"
						density="compact"
						@click="task.host ? emit('trustMember', task) : emit('retryMember', task)"
						>{{ t(task.host ? 'transferCenter.verifyHost' : 'transferCenter.retry') }}</UiButton
					>
				</div>
			</UiTransition>
		</div>
	</article>
</template>

<style scoped>
	@property --transfer-percent {
		syntax: '<percentage>';
		inherits: true;
		initial-value: 0%;
	}
	.workspace-transfer-task {
		--transfer-card-padding: 12px;
		--transfer-card-gap: 12px;
		--transfer-icon-size: 44px;
		--transfer-card-subtle: color-mix(in srgb, var(--ui-text) 5%, var(--ui-surface));
		flex: none;
		min-width: 0;
		overflow: hidden;
		border: 1px solid color-mix(in srgb, var(--ui-border) 64%, transparent);
		border-radius: 16px;
		background: var(--ui-surface);
	}
	.workspace-transfer-task-head {
		display: flex;
		min-width: 0;
		align-items: center;
		gap: var(--transfer-card-gap);
		padding: var(--transfer-card-padding);
	}
	.workspace-transfer-icon {
		position: relative;
		display: grid;
		flex: 0 0 var(--transfer-icon-size);
		place-items: center;
		inline-size: var(--transfer-icon-size);
		block-size: var(--transfer-icon-size);
		border-radius: 50%;
		background: var(--transfer-card-subtle);
		color: var(--ui-muted);
	}
	.workspace-transfer-ring {
		background: var(--ui-surface);
		color: var(--ui-text);
	}
	.workspace-transfer-ring::before {
		position: absolute;
		inset: 0;
		border-radius: inherit;
		background: conic-gradient(var(--ui-primary) var(--transfer-percent), var(--ui-border) 0);
		mask-image: radial-gradient(farthest-side, transparent calc(100% - 3px), #000 0);
		transition: --transfer-percent var(--ui-motion-duration, 140ms) ease;
		content: '';
	}
	.workspace-transfer-ring[data-indeterminate='true']::before {
		animation: workspace-transfer-spin 1100ms linear infinite;
	}
	@keyframes workspace-transfer-spin {
		to {
			transform: rotate(1turn);
		}
	}
	.workspace-transfer-percent {
		display: flex;
		align-items: baseline;
		gap: 1px;
		font-size: 13px;
		font-weight: 650;
		font-variant-numeric: tabular-nums;
		line-height: 1;
	}
	.workspace-transfer-percent span {
		color: var(--ui-muted);
		font-size: 9px;
		font-weight: 500;
	}
	.workspace-transfer-task-title {
		flex: 1 1 auto;
		min-width: 0;
	}
	.workspace-transfer-toggle {
		display: block;
		inline-size: 100%;
		margin: 0;
		padding: 0;
		border: 0;
		border-radius: 4px;
		background: transparent;
		color: var(--ui-text);
		font: inherit;
		text-align: start;
		cursor: pointer;
	}
	.workspace-transfer-toggle:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: 2px;
	}
	.workspace-transfer-name {
		display: flex;
		min-block-size: 23px;
		align-items: center;
		gap: 5px;
	}
	.workspace-transfer-task[data-finished='false'] .workspace-transfer-name strong,
	.workspace-transfer-task[data-finished='false'] .workspace-transfer-route bdi,
	.workspace-transfer-amount {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-transfer-name strong {
		min-width: 0;
		font-size: 14px;
		font-weight: 560;
	}
	.workspace-transfer-task[data-finished='true'] .workspace-transfer-name {
		min-block-size: 26px;
	}
	.workspace-transfer-task[data-finished='true'] .workspace-transfer-name strong {
		line-height: 19px;
		overflow-wrap: anywhere;
		white-space: pre-wrap;
	}
	.workspace-transfer-task[data-finished='true'] .workspace-transfer-toggle:hover strong {
		color: var(--ui-primary);
	}
	.workspace-transfer-name > svg {
		flex: none;
		color: var(--ui-muted);
		transition: rotate var(--ui-motion-duration, 140ms) ease;
	}
	.workspace-transfer-toggle[aria-expanded='true'] .workspace-transfer-name > svg {
		rotate: 180deg;
	}
	.workspace-transfer-route {
		display: flex;
		gap: 8px;
		margin: 1px 0 0;
		font-size: 12px;
		line-height: 17px;
	}
	.workspace-transfer-route > span {
		display: inline-flex;
		min-width: 0;
		align-items: baseline;
		gap: 4px;
	}
	.workspace-transfer-route > span > span {
		flex: none;
		color: var(--ui-muted);
		font-size: 11px;
	}
	.workspace-transfer-route bdi {
		min-width: 0;
		font-weight: 500;
	}
	.workspace-transfer-task[data-finished='true'] .workspace-transfer-route {
		flex-wrap: wrap;
		row-gap: 2px;
		overflow-wrap: anywhere;
	}
	.workspace-transfer-stats,
	.workspace-transfer-history-meta time {
		font: 540 12px/16px var(--ui-font-family);
		font-variant-numeric: lining-nums tabular-nums;
		white-space: nowrap;
	}
	.workspace-transfer-stats {
		display: flex;
		justify-content: space-between;
		gap: 6px;
		margin: 6px 0 0;
		color: var(--ui-muted);
		font-weight: 430;
	}
	.workspace-transfer-stats strong {
		color: var(--ui-text);
		font-weight: 540;
	}
	.workspace-transfer-rate {
		display: inline-flex;
		flex: none;
		align-items: baseline;
		gap: 6px;
		margin-inline-start: auto;
	}
	.workspace-transfer-actions,
	.workspace-transfer-history-meta {
		display: flex;
		flex: none;
		align-items: center;
		gap: 7px;
	}
	.workspace-transfer-action {
		--ui-button-height: 30px;
		--ui-button-radius: 50%;
		--ui-button-background: var(--transfer-card-subtle);
		--ui-button-text: var(--ui-muted);
	}
	.workspace-transfer-issue {
		--ui-button-text: var(--ui-warning);
		--ui-button-background: color-mix(in srgb, var(--ui-button-text) 9%, transparent);
	}
	.workspace-transfer-task[data-state='failed'] .workspace-transfer-issue {
		--ui-button-text: var(--ui-danger);
	}
	.workspace-transfer-state {
		max-inline-size: 8em;
		overflow: hidden;
		color: var(--ui-muted);
		font-size: 11px;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-transfer-history-meta {
		display: grid;
		inline-size: 44px;
		grid-template-rows: 28px 16px;
		justify-items: center;
		gap: 0;
		color: var(--ui-muted);
	}
	.workspace-transfer-history-meta .workspace-transfer-action {
		--ui-button-height: 28px;
	}
	.workspace-transfer-result {
		display: grid;
		place-items: center;
	}
	.workspace-transfer-task[data-state='completed'] .workspace-transfer-result {
		color: var(--ui-success);
	}
	.workspace-transfer-details {
		display: grid;
		gap: 10px;
		padding: 10px var(--transfer-card-padding) 12px;
		background: var(--transfer-card-subtle);
		color: var(--ui-muted);
		font-size: 12px;
		line-height: 1.4;
		overflow-wrap: anywhere;
		user-select: text;
	}
	.workspace-transfer-detail-route,
	.workspace-transfer-files-count,
	.workspace-transfer-detail-note {
		margin: 0;
	}
	.workspace-transfer-details ul,
	.workspace-transfer-detail-fields,
	.workspace-transfer-detail-fields dd {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.workspace-transfer-detail-route {
		display: grid;
		min-inline-size: 0;
		grid-template-columns: max-content minmax(0, 1fr);
		align-items: start;
		gap: 8px 7px;
	}
	.workspace-transfer-detail-route dd {
		min-inline-size: 0;
		margin: 0;
	}
	.workspace-transfer-detail-host,
	.workspace-transfer-detail-path {
		color: var(--ui-text);
		white-space: pre-wrap;
	}
	.workspace-transfer-detail-host {
		font-weight: 600;
	}
	.workspace-transfer-detail-path {
		display: block;
		margin-block-start: 2px;
		font-weight: 480;
		word-break: break-all;
	}
	.workspace-transfer-paths {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(132px, 100%), 1fr));
		gap: 3px 10px;
		color: var(--ui-text);
	}
	.workspace-transfer-paths li,
	.workspace-transfer-members li {
		display: flex;
		min-height: 24px;
		align-items: center;
		gap: 6px;
	}
	.workspace-transfer-paths svg {
		flex: none;
		color: var(--ui-muted);
	}
	.workspace-transfer-task[data-finished='true'] .workspace-transfer-paths {
		grid-template-columns: minmax(0, 1fr);
		gap: 8px;
	}
	.workspace-transfer-task[data-finished='true'] .workspace-transfer-files-count {
		margin-block-end: 6px;
	}
	.workspace-transfer-task[data-finished='true'] .workspace-transfer-paths li {
		min-height: 0;
		align-items: start;
		gap: 8px;
	}
	.workspace-transfer-file-icon {
		margin-block-start: 1px;
	}
	.workspace-transfer-file {
		min-width: 0;
	}
	.workspace-transfer-task[data-finished='true'] .workspace-transfer-file {
		display: grid;
		white-space: pre-wrap;
	}
	.workspace-transfer-task[data-finished='true'] .workspace-transfer-file-name {
		font-size: 13px;
		font-weight: 550;
	}
	.workspace-transfer-file-directory {
		color: var(--ui-muted);
	}
	.workspace-transfer-members,
	.workspace-transfer-detail-fields {
		display: grid;
		gap: 5px;
	}
	.workspace-transfer-detail-fields:empty {
		display: none;
	}
	.workspace-transfer-member-status {
		display: grid;
		flex: 1 1 auto;
		min-width: 0;
		gap: 2px;
	}
	.workspace-transfer-member-status strong,
	.workspace-transfer-detail-fields dd {
		color: var(--ui-text);
	}
	.workspace-transfer-detail-fields > div {
		display: grid;
		grid-template-columns: minmax(0, 84px) minmax(0, 1fr);
		gap: 6px;
	}
	@container transfer-panel (max-width: 360px) {
		.workspace-transfer-task {
			--transfer-card-padding: 9px;
			--transfer-card-gap: 8px;
			--transfer-icon-size: 40px;
		}
		.workspace-transfer-stats {
			gap: 4px;
			font-size: 11px;
		}
		.workspace-transfer-route,
		.workspace-transfer-actions {
			gap: 5px;
		}
		.workspace-transfer-rate {
			gap: 4px;
		}
	}
	:global(html[data-ui-motion='reduced']) .workspace-transfer-ring::before {
		animation: none;
		transition: none;
	}
	@media (prefers-reduced-motion: reduce) {
		.workspace-transfer-ring::before,
		.workspace-transfer-name svg {
			animation: none;
			transition: none;
		}
	}
</style>
