<script setup lang="ts">
	import { computed, nextTick, useTemplateRef } from 'vue';
	import { Folder, ChevronUp, Search } from '@lucide/vue';
	import { UiButton, UiDialog, UiInput, UiField, UiSelect } from 'nexus-terminal/browser/ui';
	import { ListboxContent, ListboxItem, ListboxRoot, ListboxVirtualizer } from 'reka-ui';
	import SshHostTrust from '../../../../../shared/browser/connections/SshHostTrust.vue';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import type { FileOperations } from './use-file-operations';
	import SendTargetPicker from './SendTargetPicker.vue';
	import { SendMethodSchema } from '../../shared/workspace-transfer-types';
	const props = defineProps<{
		operations: FileOperations;
		busy: boolean;
		i18n: FileManagerI18n;
		sessionId: string;
	}>();
	const { t } = props.i18n;
	const s = props.operations.state;
	// The host identity dialog owns the modal layer during a destination connection.
	// Keep the captured source selection and destination draft while it is hidden.
	const { destinationHost, connectingDestination } = props.operations;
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
	const rows = ['owner', 'group', 'others'] as const,
		columns = ['read', 'write', 'execute'] as const;
	const mode = computed(() => parseInt(s.mode, 8) || 0);
	const directoryList = useTemplateRef<HTMLElement>('directoryList');
	const directoryRowHeight = 42;
	const sendMethods = computed(() =>
		SendMethodSchema.options.map((value) => ({
			value,
			label: value === 'auto' ? t('filesMenu.automaticMethod') : value === 'sftp' ? 'SFTP' : value,
		})),
	);

	function setSendMethod(value: string | undefined) {
		const result = SendMethodSchema.safeParse(value);
		if (result.success) s.method = result.data;
	}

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
			directoryList.value?.focus({ preventScroll: true });
	}
</script>
<template>
	<UiDialog
		:open="!!s.kind && !s.overwrite && !destinationHost"
		:title="title"
		:description="description"
		:close-label="t('close')"
		:show-close="!busy"
		:close-on-escape="!busy"
		:close-on-interact-outside="!busy"
		@update:open="!$event && !destinationHost && operations.close()"
	>
		<form
			v-if="s.kind !== 'remove'"
			:id="'file-operation-' + sessionId"
			class="workspace-file-dialog"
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
			<SendTargetPicker
				v-if="s.kind === 'send'"
				v-model="s.targets"
				:targets="operations.servers.value"
				:busy="busy"
				:i18n="i18n"
			/>
			<UiButton
				v-if="s.kind === 'send' && s.targets.length === 1 && !operations.destinationSession.value"
				appearance="ghost"
				:disabled="busy"
				:loading="connectingDestination"
				@click="operations.connectDestination()"
				>{{ t('filesMenu.connectToBrowse') }}</UiButton
			>
			<UiField v-if="s.kind === 'send'" :label="t('filesMenu.sendMethod')" v-slot="field">
				<UiSelect
					:id="field.id"
					:model-value="s.method"
					:options="sendMethods"
					:disabled="busy"
					@update:model-value="setSendMethod"
				/>
			</UiField>
			<template v-if="s.kind === 'extract' || s.kind === 'send'">
				<UiField :label="t('filesMenu.destination')" v-slot="field"
					><div class="workspace-directory-input">
						<UiInput v-model="s.destination" :id="field.id" :disabled="busy" /><UiButton
							:aria-label="t('filesMenu.browse')"
							:loading="s.reading"
							:disabled="busy || (s.kind === 'send' && !operations.destinationSession.value)"
							@click="browse()"
							><Search :size="16"
						/></UiButton></div
				></UiField>
				<div v-if="s.browsing" class="workspace-directory-picker">
					<UiButton
						appearance="ghost"
						:aria-label="t('filesMenu.parentFolder')"
						:title="t('filesMenu.parentFolder')"
						:disabled="busy || s.reading || s.destination === '/'"
						@click="browse(s.destination.replace(/\/[^/]+\/?$/, '') || '/')"
					>
						<ChevronUp :size="16" aria-hidden="true" />..
					</UiButton>
					<ListboxRoot :key="s.destination" :disabled="busy || s.reading">
						<ListboxContent as-child :aria-label="t('filesMenu.subfolders')" :aria-busy="s.reading">
							<div
								ref="directoryList"
								class="workspace-directory-list"
								:style="{ '--workspace-directory-row-height': directoryRowHeight + 'px' }"
							>
								<ListboxVirtualizer
									v-if="s.directories.length"
									:options="s.directories"
									:estimate-size="directoryRowHeight"
									:overscan="5"
									:text-content="(entry) => entry.name"
									v-slot="{ option }"
								>
									<ListboxItem
										class="workspace-directory-option"
										:value="option.path"
										:title="option.name"
										@select.prevent="browse(option.path)"
									>
										<Folder :size="16" aria-hidden="true" />
										<span>{{ option.name }}</span>
									</ListboxItem>
								</ListboxVirtualizer>
								<ListboxItem v-else value="" disabled class="workspace-directory-option">
									{{ t('filesMenu.noSubfolders') }}
								</ListboxItem>
							</div>
						</ListboxContent>
					</ListboxRoot>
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
				>{{ t(s.kind === 'remove' ? 'remove' : s.kind === 'send' ? 'filesMenu.sendAction' : 'save') }}</UiButton
			></template
		>
	</UiDialog>
	<SshHostTrust
		:host="destinationHost"
		:busy="connectingDestination"
		:i18n="i18n"
		@confirm="operations.confirmDestination()"
		@cancel="operations.cancelDestination()"
	/>
	<UiDialog
		:open="s.overwrite"
		:title="t('filesMenu.overwrite')"
		:description="t('filesMenu.overwriteHint')"
		:close-label="t('cancel')"
		:show-close="!busy"
		:close-on-escape="!busy"
		:close-on-interact-outside="!busy"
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
	.workspace-file-dialog {
		display: grid;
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
		grid-template-columns: 1.4fr repeat(3, 1fr);
		gap: 12px;
		text-align: center;
		font-size: 12px;
	}
	.workspace-permissions > span:nth-child(4n + 1) {
		text-align: start;
	}
	.workspace-permissions input {
		accent-color: var(--ui-primary);
	}
	.workspace-directory-input {
		display: flex;
		gap: 6px;
	}
	.workspace-directory-input :deep(.ui-input) {
		flex: 1;
		min-width: 0;
	}
	.workspace-directory-picker {
		display: flex;
		flex-direction: column;
		border: 1px solid var(--ui-border);
		border-radius: 10px;
		padding: 4px;
	}
	.workspace-directory-picker .ui-button {
		justify-content: flex-start;
	}
	.workspace-directory-list {
		max-block-size: 176px;
		min-inline-size: 0;
		overflow: auto;
		overscroll-behavior: contain;
	}
	.workspace-directory-option {
		display: flex;
		align-items: center;
		gap: 8px;
		box-sizing: border-box;
		width: 100%;
		height: var(--workspace-directory-row-height);
		padding-inline: 10px;
		border-radius: var(--ui-radius, 8px);
		color: var(--ui-text);
		font-size: 13px;
		cursor: pointer;
	}
	.workspace-directory-option svg {
		flex: none;
	}
	.workspace-directory-option span {
		min-inline-size: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-directory-option:not([data-disabled]):is(:hover, [data-highlighted]) {
		background: color-mix(in srgb, var(--ui-primary) 13%, transparent);
	}
	.workspace-directory-option:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
	}
	.workspace-directory-option[data-disabled] {
		color: var(--ui-muted);
		cursor: default;
	}
</style>
