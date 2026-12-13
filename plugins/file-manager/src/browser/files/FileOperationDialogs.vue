<script setup lang="ts">
	import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
	import { Folder, FolderOpen } from '@lucide/vue';
	import { UiButton, UiDialog, UiInput, UiField, UiSelect } from 'nexus-terminal/browser/ui';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import type { FileOperations } from './use-file-operations';
	import DirectoryOptions from './DirectoryOptions.vue';
	import FileIcon from './FileIcon.vue';
	import SendFilesDialog from './SendFilesDialog.vue';
	const props = defineProps<{
		operations: FileOperations;
		busy: boolean;
		i18n: FileManagerI18n;
		sessionId: string;
	}>();
	const { t } = props.i18n;
	const s = props.operations.state;
	const title = computed(() =>
		t(
			['mkdir', 'file', 'rename', 'remove'].includes(s.kind ?? '')
				? s.kind!
				: 'filesMenu.' + (s.kind ?? 'permissions'),
		),
	);
	const description = computed(() => {
		if (s.kind === 'remove') return t('filesMenu.removeHint', { count: s.entries.length });
		if (s.kind === 'permissions' && s.entries.some((entry) => entry.kind === 'link'))
			return t('filesMenu.linkPermissionsHint');
	});
	const pageSize = 50;
	const reviewLimit = ref(pageSize);
	watch(
		() => s.entries,
		() => {
			reviewLimit.value = pageSize;
		},
	);
	const rows = ['owner', 'group', 'others'] as const,
		columns = ['read', 'write', 'execute'] as const;
	const mode = computed(() => parseInt(s.mode, 8) || 0);
	const directoryList = useTemplateRef('directoryList');

	function toggle(bit: number) {
		s.mode = (mode.value ^ bit).toString(8).padStart(3, '0');
	}

	async function browse(destination = s.destination) {
		if (props.busy || s.reading) return;
		const origin = document.activeElement;
		const previous = s.directories;
		await props.operations.browse(destination);
		await nextTick();
		// A new path remounts the list. Restore focus unless the user moved it during the request.
		if (
			s.browsing &&
			s.directories !== previous &&
			(document.activeElement === origin || document.activeElement === document.body)
		)
			directoryList.value?.focus();
	}
</script>
<template>
	<SendFilesDialog :operations="operations" :busy="busy" :i18n="i18n" />
	<UiDialog
		:open="!!s.kind && s.kind !== 'send' && !s.overwrite"
		:title="title"
		:description="description"
		:close-label="t('close')"
		:close-disabled="busy"
		@update:open="!$event && operations.close()"
	>
		<template v-if="s.kind === 'remove'">
			<bdi v-if="s.entries.length === 1" class="file-review-path">{{ s.entries[0].path }}</bdi>
			<details v-else class="file-remove-review">
				<summary>{{ t('filesMenu.review') }}</summary>
				<ul>
					<li v-for="entry in s.entries.slice(0, reviewLimit)" :key="entry.path">
						<FileIcon :name="entry.name" :kind="entry.kind" />
						<bdi class="file-review-path">{{ entry.path }}</bdi>
					</li>
				</ul>
				<UiButton v-if="reviewLimit < s.entries.length" block @click="reviewLimit += pageSize">{{
					t('filesMenu.showMore', { count: s.entries.length - reviewLimit })
				}}</UiButton>
			</details>
		</template>
		<form
			v-else
			:id="'file-operation-' + sessionId"
			class="workspace-file-dialog"
			:data-operation="s.kind"
			@submit.prevent="operations.save()"
		>
			<UiField v-if="s.kind === 'compress'" :label="t('filesMenu.format')" v-slot="field"
				><UiSelect
					:id="field.id"
					:model-value="s.encrypted ? 'encrypted-zip' : s.format"
					:disabled="busy"
					:options="[
						{ value: 'zip', label: 'ZIP' },
						{ value: 'encrypted-zip', label: t('filesMenu.encryptedZip') },
						{ value: 'tar.gz', label: 'tar.gz' },
						{ value: 'tar.bz2', label: 'tar.bz2' },
					]"
					@update:model-value="operations.setFormat($event)"
			/></UiField>

			<UiField
				v-if="['mkdir', 'file', 'rename', 'compress'].includes(s.kind ?? '')"
				:label="t('fileName')"
				v-slot="field"
				><UiInput v-model="s.name" :id="field.id" :disabled="busy" autofocus
			/></UiField>
			<template v-if="s.kind === 'permissions'">
				<UiField :label="t('filesMenu.mode')" v-slot="field"
					><UiInput v-model="s.mode" :id="field.id" :disabled="busy" inputmode="numeric" maxlength="4"
				/></UiField>
				<div class="workspace-permissions">
					<span></span><span v-for="column in columns" :key="column">{{ t('filesMenu.' + column) }}</span
					><template v-for="(row, index) in rows" :key="row"
						><span>{{ t('filesMenu.' + row) }}</span
						><label v-for="(column, col) in columns" :key="column"
							><input
								type="checkbox"
								:id="'file-permission-' + sessionId + '-' + row + '-' + column"
								:aria-label="t('filesMenu.' + row) + ' ' + t('filesMenu.' + column)"
								:disabled="busy"
								:checked="!!(mode & (1 << ((2 - index) * 3 + 2 - col)))"
								@change="toggle(1 << ((2 - index) * 3 + 2 - col))" /></label
					></template>
				</div>
			</template>
			<template v-if="s.kind === 'extract'">
				<UiField class="workspace-destination-field" :label="t('filesMenu.destination')" v-slot="field">
					<UiInput v-model="s.destination" :id="field.id" :disabled="busy" :spellcheck="false">
						<template #leading><Folder :size="16" aria-hidden="true" /></template>
						<template #trailing>
							<UiButton
								class="workspace-destination-action"
								appearance="ghost"
								icon-only
								:aria-label="t('filesMenu.browse')"
								:loading="s.reading"
								loading-focusable
								:disabled="busy"
								@click="browse()"
								><FolderOpen :size="17" aria-hidden="true"
							/></UiButton>
						</template>
					</UiInput>
				</UiField>
				<div v-if="s.browsing" class="workspace-directory-picker">
					<UiButton
						appearance="ghost"
						:aria-label="t('filesMenu.parentFolder')"
						:title="t('filesMenu.parentFolder')"
						:disabled="busy || s.reading || s.destination === '/'"
						@click="browse(s.destination.replace(/\/[^/]+\/?$/, '') || '/')"
					>
						<FileIcon name=".." kind="directory" />..
					</UiButton>
					<DirectoryOptions
						ref="directoryList"
						:path="s.destination"
						:entries="s.directories"
						:busy="busy || s.reading"
						:i18n="i18n"
						@browse="browse"
					/>
				</div>
			</template>
			<UiField
				v-if="s.kind === 'extract' || (s.kind === 'compress' && s.encrypted)"
				:label="t('filesMenu.password')"
				v-slot="field"
				><UiInput v-model="s.password" :id="field.id" type="password" autocomplete="off" :disabled="busy"
			/></UiField>
			<label v-if="s.kind === 'extract'" class="workspace-extract-overwrite">
				<input v-model="s.replaceExisting" type="checkbox" :disabled="busy" />
				<span>{{ t('filesMenu.extractOverwrite') }}</span>
			</label>
		</form>
		<template #footer
			><UiButton :disabled="busy" @click="operations.close()">{{ t('cancel') }}</UiButton
			><UiButton
				:tone="s.kind === 'remove' ? 'danger' : 'primary'"
				:loading="busy"
				:disabled="!operations.valid.value"
				@click="operations.save()"
				>{{ t(s.kind === 'remove' ? 'remove' : 'save') }}</UiButton
			></template
		>
	</UiDialog>
	<UiDialog
		:open="s.overwrite"
		:title="t('filesMenu.overwrite')"
		:description="t('filesMenu.overwriteHint')"
		:close-label="t('close')"
		:close-disabled="busy"
		@update:open="!$event && operations.cancelOverwrite()"
		><template #footer
			><UiButton :disabled="busy" @click="operations.cancelOverwrite()">{{ t('cancel') }}</UiButton
			><UiButton tone="danger" :loading="busy" @click="operations.confirmOverwrite()">{{
				t('continue')
			}}</UiButton></template
		></UiDialog
	>
</template>
<style scoped>
	.file-remove-review summary {
		color: var(--ui-primary);
		font-size: 14px;
		font-weight: 500;
		cursor: pointer;
		padding-block: 12px;
	}
	.file-remove-review summary:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
		border-radius: 9px;
	}
	.file-remove-review ul {
		list-style: none;
		padding: 0;
		margin: 0 0 8px;
	}
	.file-remove-review li {
		display: flex;
		align-items: start;
		gap: 8px;
		padding-block: 8px;
		border-block-start: 1px solid var(--ui-border);
	}
	.file-review-path {
		display: block;
		white-space: pre-wrap;
		min-width: 0;
		overflow-wrap: anywhere;
		user-select: text;
		font-size: 14px;
		line-height: 20px;
	}

	.workspace-file-dialog {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 16px;
	}
	.workspace-extract-overwrite {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.workspace-extract-overwrite input {
		accent-color: var(--ui-primary);
	}
	.workspace-permissions {
		display: grid;
		grid-template-columns: 1.3fr repeat(3, minmax(0, 1fr));
		align-items: center;
		gap: 4px;
		text-align: center;
		font-size: 13px;
	}
	.workspace-permissions > span:nth-child(4n + 1) {
		text-align: start;
	}
	.workspace-permissions label {
		display: grid;
		place-items: center;
		min-block-size: 44px;
		cursor: pointer;
	}
	.workspace-permissions input {
		width: 16px;
		height: 16px;
		accent-color: var(--ui-primary);
	}
	.workspace-destination-field :deep([data-ui='input']) {
		padding-inline-end: 4px;
	}
	.workspace-destination-action {
		--ui-button-height: var(--ui-input-height, 36px);
		--ui-button-radius: 7px;
	}
	.workspace-directory-picker {
		display: flex;
		flex-direction: column;
		padding: 5px;
		border: 1px solid color-mix(in srgb, var(--ui-border) 68%, transparent);
		border-radius: 12px;
		background: color-mix(in srgb, var(--ui-text) 3%, var(--ui-surface));
	}
	.workspace-directory-picker [data-ui='button'] {
		--ui-button-padding-inline: 10px;
		justify-content: flex-start;
	}
	.workspace-directory-picker :deep(.workspace-directory-list) {
		max-block-size: 176px;
	}
</style>
