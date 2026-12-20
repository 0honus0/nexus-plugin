<script setup lang="ts">
	import { useFileManagerServices } from '../file-manager-services.js';
	import { computed, nextTick, ref, shallowRef, useId, useTemplateRef, watch } from 'vue';
	import {
		ArrowUp,
		Check,
		ChevronLeft,
		Folder,
		FolderOpen,
		LoaderCircle,
		Pencil,
		SendHorizontal,
		Server,
	} from '@lucide/vue';
	import {
		UiBadge,
		UiButton,
		UiDialog,
		UiEmptyState,
		UiField,
		UiInput,
		UiScrollArea,
		UiSelect,
	} from 'nexus-terminal/browser/ui';
	import SshHostTrust from '../connections/SshHostTrust.vue';
	import { RemotePathSchema } from '../../shared/workspace-file-types';
	import { SendMethodSchema } from '../../shared/workspace-transfer-types';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import DirectoryOptions from './DirectoryOptions.vue';
	import SendTargetPicker from './SendTargetPicker.vue';
	import type { FileOperations } from './use-file-operations';

	const UiTabs = useFileManagerServices().ui.getUiTabs();
	const props = defineProps<{ operations: FileOperations; busy: boolean; i18n: FileManagerI18n }>();
	const { operations, i18n } = props;
	const { t, n } = i18n;
	const s = operations.state;
	const directory = operations.sendDirectory;
	const section = ref('servers');
	const edit = ref<{ id: string; path: string }>();
	const editTrigger = shallowRef<HTMLElement>();
	const titleId = useId();
	const sourceId = useId();
	const destinationId = useId();
	const editId = useId();
	const directoryPane = useTemplateRef<HTMLElement>('directoryPane');
	const directoryList = useTemplateRef('directoryList');
	const title = computed(() => t('filesMenu.send'));
	const source = computed(() =>
		s.entries.length === 1 ? s.entries[0].name : t('filesMenu.selected', { count: n(s.entries.length) }),
	);
	const selected = computed(() => {
		const byId = new Map(operations.servers.value.map((server) => [server.id, server]));
		return s.targets.flatMap((id) => byId.get(id) ?? []);
	});
	const browseTarget = computed(() => selected.value.find(({ id }) => id === directory.target.value?.connectionId));
	const listing = directory.listing;
	const location = computed(() => listing.value?.path ?? directory.target.value?.path ?? '');
	const parent = computed(() => {
		const path = listing.value?.path;
		if (!path || path === '/') return;
		return path.replace(/\/[^/]+\/?$/u, '') || '/';
	});
	const reading = computed(() => directory.connecting.value || directory.reading.value);
	const tabs = computed(() => [
		{ value: 'servers', label: t('filesMenu.serverTab') },
		{ value: 'paths', label: t('filesMenu.directoryTab') },
	]);
	const sendMethods = computed(() =>
		SendMethodSchema.options.map((value) => ({
			value,
			label: value === 'auto' ? t('filesMenu.automaticMethod') : value === 'rsync' ? value : value.toUpperCase(),
		})),
	);
	const methodHint = computed(() =>
		t('filesMenu.' + (s.method === 'auto' ? 'autoHint' : s.method === 'sftp' ? 'relayHint' : 'directHint')),
	);
	const disabled = computed(() => !operations.valid.value || !!edit.value);

	const pathFor = (id: string) => s.targetDirectories.get(id) ?? s.destination;

	const validPath = (path: string) => RemotePathSchema.safeParse(path).success;

	function setMethod(value: string | undefined) {
		const parsed = SendMethodSchema.safeParse(value);
		if (parsed.success) s.method = parsed.data;
	}

	function send() {
		if (!disabled.value) void operations.save();
	}

	function editPath(id: string, trigger: HTMLElement) {
		if (edit.value?.id === id) return endEdit();
		editTrigger.value = trigger;
		edit.value = { id, path: pathFor(id) };
		void nextTick(() => document.getElementById(editId)?.focus());
	}

	function endEdit() {
		edit.value = undefined;
		const trigger = editTrigger.value;
		editTrigger.value = undefined;
		void nextTick(() => trigger?.focus({ preventScroll: true }));
	}

	function setPath(path?: string) {
		if (!edit.value || (path !== undefined && !validPath(path))) return;
		if (path === undefined) s.targetDirectories.delete(edit.value.id);
		else s.targetDirectories.set(edit.value.id, path);
		directory.close();
		endEdit();
	}

	function openBrowser() {
		const draft = edit.value;
		if (draft) void directory.open(draft.id, draft.path);
	}

	function backToEdit() {
		directory.close();
		void nextTick(() => document.getElementById(editId)?.focus({ preventScroll: true }));
	}

	function escape(event: KeyboardEvent) {
		if (event.defaultPrevented || !edit.value) return;
		event.preventDefault();
		if (directory.target.value) backToEdit();
		else endEdit();
	}

	watch([() => s.kind, () => s.targets], ([kind, targets]) => {
		if (kind !== 'send') {
			edit.value = undefined;
			editTrigger.value = undefined;
			section.value = 'servers';
		} else if (edit.value && !targets.includes(edit.value.id)) {
			edit.value = undefined;
			editTrigger.value = undefined;
		}
	});

	watch(
		listing,
		(value) => {
			const pane = directoryPane.value;
			if (
				value &&
				pane &&
				getComputedStyle(pane).visibility === 'visible' &&
				(document.activeElement === document.body || pane.contains(document.activeElement))
			)
				directoryList.value?.focus();
		},
		{ flush: 'post' },
	);
</script>

<template>
	<UiDialog
		class="workspace-send-dialog"
		:open="s.kind === 'send' && !directory.host.value"
		:title="title"
		:aria-labelledby="titleId"
		:aria-describedby="sourceId"
		:close-label="t('close')"
		:close-disabled="busy"
		@update:open="!$event && !directory.host.value && operations.close()"
		@escape-key-down="escape"
	>
		<template #title>
			<span class="workspace-send-title">
				<span class="workspace-send-title-icon"><SendHorizontal :size="17" aria-hidden="true" /></span>
				<span class="workspace-send-heading">
					<span :id="titleId">{{ title }}</span>
					<bdi :id="sourceId" class="workspace-send-source" :data-ui-tooltip="source">{{ source }}</bdi>
				</span>
			</span>
		</template>
		<template #body>
			<form class="workspace-send-body" @submit.prevent="send">
				<UiTabs v-model="section" :label="title" :options="tabs" stable-height class="workspace-send-tabs">
					<template #servers>
						<SendTargetPicker
							v-model="s.targets"
							:targets="operations.servers.value"
							:busy="busy"
							:i18n="i18n"
						/>
					</template>
					<template #paths>
						<div v-show="!browseTarget" class="workspace-send-pane">
							<UiField
								class="workspace-send-common"
								:label="t('filesMenu.sharedDirectory')"
								v-slot="field"
							>
								<UiInput
									:id="field.id"
									v-model="s.destination"
									:invalid="!validPath(s.destination)"
									:disabled="busy"
									density="compact"
									spellcheck="false"
									autocomplete="off"
									dir="auto"
									><template #leading><Folder :size="15" aria-hidden="true" /></template
								></UiInput>
							</UiField>
							<UiScrollArea gutter="stable" class="workspace-send-paths">
								<ul
									v-if="selected.length"
									class="workspace-send-assignments"
									:aria-label="t('filesMenu.targetServers')"
								>
									<li v-for="target in selected" :key="target.id" class="workspace-send-assignment">
										<div class="workspace-send-assignment-heading">
											<UiBadge
												class="workspace-send-path-badge"
												:tone="s.targetDirectories.has(target.id) ? 'primary' : 'neutral'"
											>
												{{
													t(
														s.targetDirectories.has(target.id)
															? 'filesMenu.customPath'
															: 'filesMenu.sharedPath',
													)
												}}
											</UiBadge>
											<div class="workspace-send-assignment-text">
												<bdi class="workspace-send-assignment-name">{{ target.name }}</bdi>
												<bdi
													class="workspace-send-path-value"
													:data-ui-tooltip="pathFor(target.id)"
												>
													<span
														v-for="(part, index) in pathFor(target.id).split(
															/(?<=[^/][/])/u,
														)"
														:key="index"
														>{{ part }}</span
													>
												</bdi>
											</div>
											<UiButton
												appearance="ghost"
												density="compact"
												icon-only
												:aria-label="t('filesMenu.editDirectory', { name: target.name })"
												:aria-expanded="edit?.id === target.id"
												:disabled="busy"
												@click="editPath(target.id, $event.currentTarget as HTMLElement)"
												><Pencil :size="14" aria-hidden="true"
											/></UiButton>
										</div>
										<div v-if="edit?.id === target.id" class="workspace-send-editor">
											<UiInput
												:id="editId"
												v-model="edit.path"
												:aria-label="t('filesMenu.customDirectory')"
												:invalid="!validPath(edit.path)"
												:disabled="busy"
												density="compact"
												spellcheck="false"
												autocomplete="off"
												dir="auto"
											>
												<template #leading><Folder :size="15" aria-hidden="true" /></template>
												<template #trailing>
													<UiButton
														appearance="ghost"
														density="compact"
														icon-only
														:aria-label="t('filesMenu.browse')"
														:disabled="busy"
														@click="openBrowser"
														><FolderOpen :size="15" aria-hidden="true"
													/></UiButton>
												</template>
											</UiInput>
											<div class="workspace-send-editor-actions">
												<UiButton
													v-if="s.targetDirectories.has(target.id)"
													class="workspace-send-reset"
													appearance="ghost"
													density="compact"
													@click="setPath()"
												>
													{{ t('filesMenu.resetDirectory') }}
												</UiButton>
												<UiButton appearance="ghost" density="compact" @click="endEdit">{{
													t('cancel')
												}}</UiButton>
												<UiButton
													tone="primary"
													appearance="soft"
													density="compact"
													:disabled="!validPath(edit.path)"
													@click="setPath(edit.path)"
												>
													{{ t('filesMenu.applyDirectory') }}
												</UiButton>
											</div>
										</div>
									</li>
								</ul>
								<UiEmptyState
									v-else
									class="workspace-send-empty"
									:title="t('filesMenu.chooseTargets')"
									:icon="Server"
								/>
							</UiScrollArea>
						</div>
						<section
							v-if="browseTarget"
							ref="directoryPane"
							class="workspace-send-pane"
							:aria-label="browseTarget.name"
						>
							<header class="workspace-send-browser-heading">
								<UiButton
									appearance="ghost"
									density="compact"
									icon-only
									:aria-label="t('filesMenu.backToDirectories')"
									@click="backToEdit"
								>
									<ChevronLeft :size="17" aria-hidden="true" />
								</UiButton>
								<h3>{{ browseTarget.name }}</h3>
							</header>
							<div class="workspace-send-address">
								<UiButton
									appearance="ghost"
									icon-only
									:aria-label="t('filesMenu.parentFolder')"
									:disabled="reading || !parent"
									@click="parent && directory.browse(parent)"
									><ArrowUp :size="16"
								/></UiButton>
								<bdi :id="destinationId" :data-ui-tooltip="location">{{ location }}</bdi>
								<UiButton
									class="workspace-send-pick"
									appearance="soft"
									tone="primary"
									density="compact"
									icon-only
									:aria-label="t('filesMenu.selectCurrentDirectory')"
									:aria-describedby="destinationId"
									:disabled="reading || !listing"
									@click="listing && setPath(listing.path)"
									><Check :size="16" aria-hidden="true"
								/></UiButton>
							</div>
							<div class="workspace-send-directory-table" :aria-busy="reading">
								<div class="workspace-send-directory-column">{{ t('sortName') }}</div>
								<DirectoryOptions
									ref="directoryList"
									:path="location"
									:entries="listing?.entries ?? []"
									:empty="!!listing"
									:busy="reading"
									:i18n="i18n"
									@browse="directory.browse($event)"
								/>
								<div v-if="reading" class="workspace-send-directory-feedback">
									<LoaderCircle
										:size="18"
										class="file-catalog-connection-spinner"
										role="status"
										:aria-label="t('loadingFiles')"
									/>
								</div>
								<div v-else-if="!listing" class="workspace-send-directory-feedback">
									<UiButton density="compact" @click="openBrowser">{{
										t('transferCenter.retry')
									}}</UiButton>
								</div>
							</div>
						</section>
					</template>
				</UiTabs>
			</form>
		</template>
		<template #footer>
			<div class="workspace-send-footer">
				<UiField class="workspace-send-method" :label="t('filesMenu.sendMethod')" v-slot="field">
					<UiSelect
						:id="field.id"
						:model-value="s.method"
						:options="sendMethods"
						:data-ui-tooltip="methodHint"
						:aria-description="methodHint"
						:disabled="busy"
						density="compact"
						appearance="filled"
						@update:model-value="setMethod"
					/>
				</UiField>
				<div class="workspace-send-actions">
					<UiButton :disabled="busy" @click="operations.close()">{{ t('cancel') }}</UiButton>
					<UiButton tone="primary" :loading="busy" :disabled="disabled" @click="send">
						{{
							s.targets.length
								? t('filesMenu.sendSelected', { count: n(s.targets.length) })
								: t('filesMenu.sendAction')
						}}
					</UiButton>
				</div>
			</div>
		</template>
	</UiDialog>
	<SshHostTrust
		:host="directory.host.value"
		:busy="directory.connecting.value"
		:i18n="i18n"
		@confirm="directory.confirm()"
		@cancel="backToEdit"
	/>
</template>

<style>
	[data-ui='dialog'].workspace-send-dialog {
		--ui-dialog-width: 812px;
		--ui-dialog-padding: 18px;
		--send-panel-padding: 11px;
		--send-panel-border: color-mix(in srgb, var(--ui-border) 80%, transparent);
		--send-panel-background: color-mix(in srgb, var(--ui-text) 2%, var(--ui-background));
		container: workspace-send / inline-size;
		block-size: min(596px, calc(100dvh - 32px));
	}
</style>

<style scoped>
	.workspace-send-title,
	.workspace-send-assignment-heading,
	.workspace-send-browser-heading,
	.workspace-send-address {
		display: flex;
		min-inline-size: 0;
		align-items: center;
		gap: 8px;
	}
	.workspace-send-title {
		gap: 10px;
	}
	.workspace-send-title-icon {
		display: grid;
		inline-size: 34px;
		block-size: 34px;
		flex: none;
		place-items: center;
		border-radius: 9px;
		background: color-mix(in srgb, var(--ui-primary) 10%, var(--ui-surface));
		color: var(--ui-primary);
	}
	.workspace-send-heading {
		display: grid;
		min-inline-size: 0;
		gap: 2px;
	}
	.workspace-send-source {
		overflow: hidden;
		color: var(--ui-muted);
		font-size: 11.5px;
		font-weight: 440;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-send-body {
		display: flex;
		min-block-size: 0;
		flex: 1;
		padding-inline: 13px;
	}
	.workspace-send-tabs {
		display: grid;
		min-block-size: 0;
		min-inline-size: 0;
		flex: 1;
		grid-template-rows: auto minmax(0, 1fr);
		gap: 8px;
	}
	.workspace-send-tabs :deep([data-ui-part='tabs-list']) {
		border: 1px solid var(--send-panel-border);
	}
	.workspace-send-tabs :deep([data-ui-part='tabs-trigger']) {
		min-block-size: 33px;
		padding-block: 4px;
	}
	.workspace-send-tabs :deep([data-ui-part='tabs-panels']) {
		min-block-size: 0;
	}
	.workspace-send-tabs :deep([data-ui-part='tabs-panel']) {
		display: flex;
		min-block-size: 0;
		overflow: hidden;
		padding-block-start: 8px;
		border: 1px solid var(--send-panel-border);
		border-radius: 12px;
		background: var(--send-panel-background);
	}
	.workspace-send-pane {
		display: flex;
		min-block-size: 0;
		min-inline-size: 0;
		flex: 1;
		flex-direction: column;
		gap: 8px;
	}
	.workspace-send-browser-heading h3 {
		margin: 0;
		font-size: 14px;
		font-weight: 600;
	}
	.workspace-send-common {
		min-block-size: 32px;
		flex: none;
		grid-template-columns: auto minmax(0, 1fr);
		align-items: center;
		gap: 9px;
		margin-inline: var(--send-panel-padding);
	}
	.workspace-send-common :deep([data-ui-part='field-label']) {
		font-size: 12px;
		font-weight: 600;
	}
	.workspace-send-paths {
		min-block-size: 0;
		flex: 1;
		padding: 0 calc(var(--send-panel-padding) - 3px) var(--send-panel-padding) var(--send-panel-padding);
	}
	.workspace-send-assignments {
		display: grid;
		gap: 5px;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.workspace-send-assignment {
		min-inline-size: 0;
		overflow: hidden;
		border: 1px solid var(--send-panel-border);
		border-radius: 9px;
		background: var(--ui-surface);
	}
	.workspace-send-assignment:has([aria-expanded='true']) {
		border-color: color-mix(in srgb, var(--ui-primary) 32%, var(--ui-border));
	}
	.workspace-send-assignment-heading {
		padding: 6px 7px;
	}
	.workspace-send-assignment-text {
		display: grid;
		min-inline-size: 0;
		flex: 1;
		gap: 2px;
	}
	.workspace-send-assignment-name {
		font-size: 13px;
		font-weight: 580;
		overflow-wrap: anywhere;
	}
	.workspace-send-path-badge {
		min-inline-size: 4.5em;
		flex: none;
		justify-content: center;
		padding: 3px 6px;
		font-size: 10.5px;
	}
	.workspace-send-path-value {
		max-inline-size: 100%;
		color: var(--ui-muted);
		font-size: 12px;
		overflow-wrap: anywhere;
		user-select: text;
		white-space: pre-wrap;
	}
	.workspace-send-path-value > span {
		display: inline-block;
		max-inline-size: 100%;
		vertical-align: top;
	}
	.workspace-send-editor {
		display: grid;
		gap: 6px;
		padding: 0 8px 8px;
	}
	.workspace-send-editor-actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: 5px;
	}
	.workspace-send-reset {
		margin-inline-end: auto;
	}
	.workspace-send-browser-heading {
		min-block-size: 30px;
		flex: none;
		padding-inline: 6px var(--send-panel-padding);
	}
	.workspace-send-browser-heading h3 {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-send-address {
		min-block-size: 35px;
		flex: none;
		margin-inline: var(--send-panel-padding);
		padding: 3px 4px 3px 8px;
		border: 1px solid var(--send-panel-border);
		border-radius: 8px;
		background: var(--ui-surface);
		color: var(--ui-muted);
		font-size: 12px;
	}
	.workspace-send-address bdi {
		min-inline-size: 0;
		flex: 1;
		overflow: hidden;
		text-overflow: ellipsis;
		user-select: text;
		white-space: nowrap;
	}
	.workspace-send-pick {
		--ui-button-height: 26px;
		flex: none;
	}
	.workspace-send-directory-table {
		position: relative;
		display: flex;
		min-block-size: 0;
		flex: 1;
		flex-direction: column;
		margin: 0 var(--send-panel-padding) var(--send-panel-padding);
		overflow: hidden;
		border: 1px solid var(--send-panel-border);
		border-radius: 9px;
		background: var(--ui-surface);
	}
	.workspace-send-directory-column {
		flex: none;
		padding: 6px 10px;
		border-block-end: 1px solid var(--send-panel-border);
		background: color-mix(in srgb, var(--ui-text) 4%, var(--ui-surface));
		color: var(--ui-muted);
		font-size: 11px;
		font-weight: 600;
	}
	.workspace-send-directory-feedback {
		position: absolute;
		inset: 30px 0 0;
		display: grid;
		place-items: center;
		background: color-mix(in srgb, var(--ui-surface) 88%, transparent);
		color: var(--ui-muted);
	}
	.workspace-send-empty {
		padding: 15px 6px;
	}
	.workspace-send-footer {
		display: flex;
		min-inline-size: 0;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
	}
	.workspace-send-method {
		grid-template-columns: auto minmax(0, 100px);
		align-items: center;
		gap: 7px;
	}
	.workspace-send-method :deep([data-ui-part='field-label']) {
		color: var(--ui-muted);
		font-size: 12px;
	}
	.workspace-send-actions {
		display: grid;
		grid-template-columns: repeat(2, minmax(100px, 1fr));
		gap: 7px;
	}
	@container workspace-send (min-width: 613px) {
		.workspace-send-tabs {
			grid-template-rows: minmax(0, 1fr);
		}
		.workspace-send-tabs :deep([data-ui-part='tabs-list']) {
			display: none;
		}
		.workspace-send-tabs :deep([data-ui-part='tabs-panels']) {
			grid-template-columns: minmax(0, 0.92fr) minmax(0, 1.08fr);
			gap: 9px;
		}
		.workspace-send-tabs[data-ui='tabs']
			:deep([data-ui-part='tabs-panels'][data-stable] [data-ui-part='tabs-panel']) {
			grid-area: auto;
			visibility: visible;
			pointer-events: auto;
		}
	}
	@container workspace-send (max-width: 612px) {
		.workspace-send-body {
			padding-inline: 8px;
		}
		.workspace-send-footer {
			flex-direction: column;
			align-items: stretch;
		}
		.workspace-send-method {
			grid-template-columns: minmax(0, 1fr) minmax(0, 100px);
		}
		.workspace-send-actions {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
</style>
