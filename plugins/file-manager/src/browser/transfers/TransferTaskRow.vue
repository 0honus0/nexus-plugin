<script setup lang="ts">
	import { computed, useId } from 'vue';
	import {
		Archive,
		ArrowRight,
		Check,
		ChevronDown,
		CircleAlert,
		Copy,
		Download,
		MoreHorizontal,
		Fingerprint,
		PackageOpen,
		RotateCcw,
		Scissors,
		Upload,
		X,
	} from '@lucide/vue';
	import { UiButton, UiDropdownMenu, UiProgress, type UiMenuItem } from 'nexus-terminal/browser/ui';
	import { fileErrors } from '../files/file-messages';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import { canCancelTransfer, isTransferFinished, type TransferTask } from '../../shared/workspace-transfer-types';

	const props = defineProps<{
		task: TransferTask;
		i18n: FileManagerI18n;
		items: UiMenuItem[];
		members: TransferTask[];
		canRetry: (task: TransferTask) => boolean;
		expanded: boolean;
		dateFormat: Intl.DateTimeFormat;
	}>();
	const emit = defineEmits<{
		details: [];
		select: [id: string];
		cancelMember: [task: TransferTask];
		retryMember: [task: TransferTask];
		overwriteMember: [task: TransferTask];
		trustMember: [task: TransferTask];
	}>();
	const { t, n } = props.i18n;
	const detailsId = useId();
	const nameId = detailsId + '-name';
	const icons = {
		upload: Upload,
		download: Download,
		copy: Copy,
		move: Scissors,
		compress: Archive,
		extract: PackageOpen,
	};
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];

	function bytes(value: number) {
		const index = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10));
		return n(Math.round((value / 1024 ** index) * 10) / 10) + ' ' + units[index];
	}

	const local = computed(() => t('transferCenter.local'));
	const source = computed(() => props.task.source || local.value);
	const destination = computed(() => {
		const count = new Set(props.members.map(({ destination }) => destination)).size;
		return count > 1
			? t('transferCenter.destinations', { count: n(count) })
			: props.task.destination || local.value;
	});
	const finished = computed(() => isTransferFinished(props.task.state));
	const kind = computed(() => t('transferCenter.kinds.' + props.task.kind));
	const percent = computed(() =>
		props.task.totalBytes ? Math.min(99, Math.floor((props.task.bytes / props.task.totalBytes) * 100)) : undefined,
	);
	const showProgress = computed(
		() =>
			!finished.value &&
			!['conflict', 'canceling'].includes(props.task.state) &&
			(percent.value !== undefined || props.task.state === 'transferring'),
	);
	const progressLabel = computed(() => t('transferCenter.progress', { name: props.task.label }));
	const timestamp = computed(() => {
		if (!finished.value) return;
		const date = new Date(props.task.updatedAt);
		if (Number.isFinite(date.getTime())) return { value: date.toISOString(), label: props.dateFormat.format(date) };
	});
	const amount = computed(() => {
		if (finished.value) return props.task.bytes || props.task.state === 'completed' ? bytes(props.task.bytes) : '';
		if (props.task.totalBytes !== null) return bytes(props.task.bytes) + ' / ' + bytes(props.task.totalBytes);
		return props.task.bytes > 0 ? bytes(props.task.bytes) : '';
	});
	const rate = computed(() =>
		props.task.state === 'transferring' && props.task.speed > 0 ? bytes(props.task.speed) + '/s' : '',
	);
	const remaining = computed(() => {
		const { totalBytes, bytes, speed } = props.task;
		if (!rate.value || totalBytes === null || totalBytes <= bytes) return '';
		const seconds = (totalBytes - bytes) / speed;
		if (!Number.isFinite(seconds)) return '';
		if (seconds < 60) return t('transferCenter.remaining', { seconds: n(Math.ceil(seconds)) });
		if (seconds < 3600) return t('transferCenter.remainingMinutes', { minutes: n(Math.ceil(seconds / 60)) });
		return t('transferCenter.remainingHours', { hours: n(Math.ceil(seconds / 3600)) });
	});
	const error = computed(() => {
		if (props.task.state === 'canceled') return '';
		const code = props.task.error?.code;
		const messages = fileErrors[props.i18n.language.value] as Record<string, string>;
		return messages[String(code)] ?? (props.task.state === 'unknown' ? t('transferCenter.unknown') : '');
	});

	function memberLabel(member: TransferTask) {
		return member.kind === 'upload' ? member.label : member.destination || local.value;
	}

	function memberError(member: TransferTask) {
		const messages = fileErrors[props.i18n.language.value] as Record<string, string>;
		return member.error && (messages[String(member.error.code)] ?? String(member.error.code));
	}
</script>

<template>
	<article class="workspace-transfer-task" :data-state="task.state" :data-kind="task.kind" :aria-labelledby="nameId">
		<div class="workspace-transfer-task-head">
			<span class="workspace-transfer-kind" aria-hidden="true"
				><component :is="icons[task.kind]" :size="17"
			/></span>
			<div class="workspace-transfer-task-title">
				<button
					:id="nameId"
					class="workspace-transfer-name"
					type="button"
					:title="task.label"
					:aria-expanded="expanded"
					:aria-controls="detailsId"
					@click="emit('details')"
				>
					<strong>{{ task.label }}</strong>
					<ChevronDown :size="13" aria-hidden="true" />
				</button>
				<p class="workspace-transfer-kind-label">
					{{ kind }}
					<template v-if="task.paths.length > 1">
						· {{ t('transferCenter.batch', { count: n(task.paths.length) }) }}</template
					>
					<template v-if="finished && amount"> · {{ amount }}</template>
				</p>
			</div>
			<UiDropdownMenu :items="items" :label="t('transferCenter.more')" @select="emit('select', $event)">
				<UiButton
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="t('transferCenter.more')"
					:aria-describedby="nameId"
					><MoreHorizontal :size="17" aria-hidden="true"
				/></UiButton>
			</UiDropdownMenu>
		</div>

		<p class="workspace-transfer-route">
			<bdi :title="source" :data-local="!task.source || undefined">{{ source }}</bdi>
			<ArrowRight :size="13" aria-hidden="true" />
			<bdi :title="destination" :data-local="!task.destination || undefined">{{ destination }}</bdi>
		</p>

		<div class="workspace-transfer-statusline">
			<span class="workspace-transfer-state" :title="error || undefined">
				<Check v-if="task.state === 'completed'" :size="12" aria-hidden="true" />
				<CircleAlert
					v-else-if="task.state === 'failed' || task.state === 'unknown'"
					:size="12"
					aria-hidden="true"
				/>
				{{ t('transferCenter.states.' + task.state) }}
			</span>
			<time v-if="timestamp" :datetime="timestamp.value">{{ timestamp.label }}</time>
			<span v-else-if="showProgress && percent !== undefined" class="workspace-transfer-percent"
				>{{ n(percent) }}%</span
			>
		</div>

		<template v-if="!finished">
			<template v-if="showProgress">
				<UiProgress
					v-if="percent !== undefined"
					class="workspace-transfer-progress"
					:value="percent"
					:label="progressLabel"
				/>
				<div
					v-else
					class="workspace-transfer-progress workspace-transfer-indeterminate"
					role="progressbar"
					:aria-label="progressLabel"
				>
					<span />
				</div>
			</template>
			<div v-if="amount || rate" class="workspace-transfer-stats">
				<span v-if="amount">{{ amount }}</span>
				<span v-if="rate" class="workspace-transfer-rate">
					{{ rate }}<template v-if="remaining"> · {{ remaining }}</template>
				</span>
			</div>
		</template>

		<div :id="detailsId">
			<Transition name="workspace-transfer-detail">
				<div v-if="expanded" class="workspace-transfer-details">
					<p v-if="error" class="workspace-transfer-error">{{ error }}</p>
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
								<span v-if="memberError(member) && member.state === 'failed'">{{
									memberError(member)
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
					<dl>
						<div v-if="task.paths.length">
							<dt>{{ t(task.kind === 'upload' ? 'transferCenter.files' : 'transferCenter.from') }}</dt>
							<dd>
								<ul>
									<li v-for="(path, index) in task.paths" :key="index">
										<code>{{ path }}</code>
									</li>
								</ul>
							</dd>
						</div>
						<div>
							<dt>{{ t('transferCenter.to') }}</dt>
							<dd>
								<code v-if="task.destinationPath">{{ task.destinationPath }}</code><template v-else>{{
									destination
								}}</template>
							</dd>
						</div>
						<div v-if="task.method">
							<dt>{{ t('transferCenter.method') }}</dt>
							<dd>{{ t('transferCenter.methods.' + task.method) }}</dd>
						</div>
						<div v-if="task.currentFile && task.currentFile !== task.label">
							<dt>{{ t('transferCenter.currentFile') }}</dt>
							<dd>
								<code>{{ task.currentFile }}</code>
							</dd>
						</div>
						<div v-if="task.error && task.state !== 'canceled'">
							<dt>{{ t('transferCenter.errorCode') }}</dt>
							<dd>
								<code>{{ task.error.source }} / {{ task.error.code }}</code>
							</dd>
						</div>
					</dl>
					<p v-if="task.fallback">{{ t('transferCenter.fallback') }}</p>
					<p v-if="task.kind === 'download' && task.state === 'completed'">
						{{ t('transferCenter.browser') }}
					</p>
					<p v-if="task.state === 'unknown' && error !== t('transferCenter.unknown')">
						{{ t('transferCenter.unknown') }}
					</p>
				</div>
			</Transition>
		</div>
	</article>
</template>

<style scoped>
	.workspace-transfer-members {
		display: grid;
		gap: 6px;
		margin: 0 0 10px;
		padding: 0;
		list-style: none;
	}
	.workspace-transfer-members li {
		display: flex;
		align-items: center;
		gap: 4px;
		padding: 4px 0;
		border-bottom: 1px solid var(--ui-border);
	}
	.workspace-transfer-member-status {
		display: grid;
		flex: 1 1 auto;
		min-inline-size: 0;
		gap: 3px;
	}
	.workspace-transfer-member-status span {
		color: var(--ui-muted);
		font-size: 11px;
	}
	.workspace-transfer-member-status > * {
		overflow-wrap: anywhere;
	}
	.workspace-transfer-task {
		--transfer-kind: var(--ui-primary);
		--transfer-state: var(--ui-muted);
		display: grid;
		flex: none;
		grid-template-columns: minmax(0, 1fr);
		gap: 7px;
		min-width: 0;
		padding: 12px;
		border: 1px solid color-mix(in srgb, var(--ui-border) 82%, var(--ui-surface));
		border-radius: 13px;
		background: var(--ui-surface);
	}
	.workspace-transfer-task[data-kind='download'] {
		--transfer-kind: var(--ui-app-steel);
	}
	@container transfer-panel (max-width: 400px) {
		.workspace-transfer-task {
			gap: 6px;
			padding: 10px;
		}
		.workspace-transfer-name {
			min-height: 24px;
		}
	}
	.workspace-transfer-task[data-kind='compress'],
	.workspace-transfer-task[data-kind='extract'] {
		--transfer-kind: var(--ui-app-amber);
	}
	.workspace-transfer-task[data-state='transferring'] {
		--transfer-state: var(--ui-primary);
	}
	.workspace-transfer-task[data-state='completed'] {
		--transfer-state: var(--ui-success);
	}
	.workspace-transfer-task[data-state='failed'] {
		--transfer-state: var(--ui-danger);
	}
	.workspace-transfer-task[data-state='unknown'] {
		--transfer-state: var(--ui-warning);
	}
	.workspace-transfer-task-head {
		display: grid;
		grid-template-columns: 32px minmax(0, 1fr) auto;
		align-items: center;
		gap: 9px;
	}
	.workspace-transfer-kind {
		display: grid;
		place-items: center;
		inline-size: 32px;
		block-size: 32px;
		border-radius: 9px;
		background: color-mix(in srgb, var(--transfer-kind) 12%, transparent);
		color: var(--transfer-kind);
	}
	.workspace-transfer-task-title {
		min-width: 0;
	}
	.workspace-transfer-name {
		display: inline-flex;
		gap: 4px;
		align-items: center;
		max-width: 100%;
		padding: 0;
		border: 0;
		border-radius: 3px;
		background: transparent;
		color: var(--ui-text);
		font: inherit;
		line-height: 1.35;
		text-align: start;
		cursor: pointer;
	}
	.workspace-transfer-name strong {
		min-width: 0;
		overflow: hidden;
		font-size: 13px;
		font-weight: 650;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-transfer-name svg {
		flex: none;
		color: var(--ui-muted);
		transition: rotate var(--ui-motion-duration, 140ms) ease;
	}
	.workspace-transfer-name[aria-expanded='true'] svg {
		rotate: 180deg;
	}
	.workspace-transfer-name:hover svg {
		color: var(--ui-primary);
	}
	.workspace-transfer-name:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: 2px;
	}
	.workspace-transfer-kind-label,
	.workspace-transfer-route,
	.workspace-transfer-stats,
	time {
		margin: 0;
		color: var(--ui-muted);
		font-size: 11px;
		font-variant-numeric: tabular-nums;
		line-height: 1.4;
	}
	.workspace-transfer-route {
		display: flex;
		align-items: center;
		gap: 7px;
	}
	.workspace-transfer-route bdi {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-transfer-route bdi[data-local] {
		flex-shrink: 0;
	}
	.workspace-transfer-route svg {
		flex: none;
	}
	.workspace-transfer-statusline,
	.workspace-transfer-stats {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		column-gap: 10px;
		row-gap: 3px;
	}
	.workspace-transfer-state {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		min-width: 0;
		min-height: 22px;
		padding: 3px 7px;
		border-radius: 6px;
		background: color-mix(in srgb, var(--transfer-state) 10%, transparent);
		color: var(--transfer-state);
		font-size: 11px;
		font-weight: 560;
		line-height: 1.3;
	}
	.workspace-transfer-state svg {
		flex: none;
	}
	.workspace-transfer-statusline time,
	.workspace-transfer-percent,
	.workspace-transfer-rate {
		margin-inline-start: auto;
		text-align: end;
	}
	.workspace-transfer-percent {
		color: var(--ui-text);
		font-size: 12px;
		font-weight: 630;
		font-variant-numeric: tabular-nums;
	}
	.workspace-transfer-progress {
		--ui-progress-height: 5px;
		appearance: none;
	}
	.workspace-transfer-indeterminate {
		height: var(--ui-progress-height);
		overflow: hidden;
		border-radius: 999px;
		background: var(--ui-border);
	}
	.workspace-transfer-indeterminate span {
		display: block;
		inline-size: 35%;
		block-size: 100%;
		background: linear-gradient(90deg, transparent, var(--ui-primary), transparent);
		animation: workspace-transfer-indeterminate 1.6s ease-in-out infinite;
	}
	@keyframes workspace-transfer-indeterminate {
		from {
			transform: translateX(-100%);
		}
		to {
			transform: translateX(290%);
		}
	}
	.workspace-transfer-error {
		margin: 0;
		color: var(--ui-danger);
		font-size: 12px;
		line-height: 1.45;
		overflow-wrap: anywhere;
	}
	.workspace-transfer-task[data-state='unknown'] .workspace-transfer-error {
		color: var(--ui-warning);
	}
	.workspace-transfer-task > div:last-child:empty {
		display: none;
	}
	.workspace-transfer-details {
		padding: 10px;
		border: 1px solid color-mix(in srgb, var(--ui-border) 55%, transparent);
		border-radius: 8px;
		background: color-mix(in srgb, var(--ui-background) 56%, var(--ui-surface));
		color: var(--ui-muted);
		font-size: 11px;
		line-height: 1.55;
		user-select: text;
		overflow-wrap: anywhere;
	}
	.workspace-transfer-details dl,
	.workspace-transfer-details dd,
	.workspace-transfer-details ul {
		margin: 0;
	}
	.workspace-transfer-details dl {
		display: grid;
		gap: 7px;
	}
	.workspace-transfer-details dt {
		color: var(--ui-text);
		font-weight: 560;
	}
	.workspace-transfer-details ul {
		display: grid;
		gap: 3px;
		padding: 0;
		list-style: none;
	}
	.workspace-transfer-details code {
		font-family: var(--ui-font-mono, ui-monospace, monospace);
	}
	.workspace-transfer-details p {
		margin: 7px 0 0;
	}
	.workspace-transfer-detail-enter-active,
	.workspace-transfer-detail-leave-active {
		transition: opacity var(--ui-motion-duration, 140ms) ease;
	}
	.workspace-transfer-detail-enter-from,
	.workspace-transfer-detail-leave-to {
		opacity: 0;
	}
	html[data-ui-motion='reduced'] .workspace-transfer-indeterminate span {
		transform: translateX(93%);
		animation: none;
	}
	@media (prefers-reduced-motion: reduce) {
		.workspace-transfer-indeterminate span {
			transform: translateX(93%);
			animation: none;
		}
		.workspace-transfer-detail-enter-active,
		.workspace-transfer-detail-leave-active,
		.workspace-transfer-name svg {
			transition: none;
		}
	}
</style>
