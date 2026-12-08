<script setup lang="ts">
	import { computed, useTemplateRef } from 'vue';
	import { ListboxContent, ListboxItem, ListboxRoot, ListboxVirtualizer } from 'reka-ui';
	import { UiScrollArea } from 'nexus-terminal/browser/ui';
	import type { FileEntry } from '../../shared/workspace-file-types';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import FileIcon from './FileIcon.vue';

	interface DirectoryOption {
		readonly name: string;
		readonly path: string;
		readonly parent?: boolean;
		readonly disabled?: boolean;
	}

	const props = withDefaults(
		defineProps<{
			path: string;
			entries: FileEntry[];
			i18n: FileManagerI18n;
			busy: boolean;
			parent?: string;
			empty?: boolean;
		}>(),
		{ empty: true },
	);
	const emit = defineEmits<{ browse: [path: string] }>();
	const { t } = props.i18n;
	const list = useTemplateRef<HTMLElement>('list');
	const rowHeight = 40;
	const options = computed<DirectoryOption[]>(() => {
		const children = props.entries.length
			? props.entries
			: props.empty
				? [{ name: t('filesMenu.noSubfolders'), path: '', disabled: true }]
				: [];
		return props.parent === undefined ? children : [{ name: '..', path: props.parent, parent: true }, ...children];
	});

	function focus() {
		list.value?.focus({ preventScroll: true });
	}

	defineExpose({ focus });
</script>

<template>
	<ListboxRoot :key="path" class="workspace-directory-options" :disabled="busy">
		<ListboxContent as-child :aria-label="t('filesMenu.subfolders')" :aria-busy="busy">
			<UiScrollArea as-child gutter="stable">
				<div
					ref="list"
					class="workspace-directory-list"
					:style="{ '--workspace-directory-row-height': rowHeight + 'px' }"
				>
					<ListboxVirtualizer
						v-if="options.length"
						:options="options"
						:estimate-size="rowHeight"
						:overscan="5"
						:text-content="(entry) => entry.name"
						v-slot="{ option }"
					>
						<ListboxItem
							class="workspace-directory-option"
							:value="option.path"
							:disabled="option.disabled"
							:data-parent="option.parent || undefined"
							:aria-label="option.parent ? t('filesMenu.parentFolder') : undefined"
							:title="option.parent ? t('filesMenu.parentFolder') : option.name"
							@select.prevent="emit('browse', option.path)"
						>
							<FileIcon v-if="!option.disabled" :name="option.name" kind="directory" />
							<bdi class="workspace-directory-name">{{ option.name }}</bdi>
						</ListboxItem>
					</ListboxVirtualizer>
				</div>
			</UiScrollArea>
		</ListboxContent>
	</ListboxRoot>
</template>

<style scoped>
	.workspace-directory-options {
		display: flex;
		min-block-size: 0;
		flex: 1;
	}
	.workspace-directory-list {
		min-block-size: 0;
		flex: 1;
		padding-inline: 4px;
	}
	.workspace-directory-option {
		inset-inline: 0;
		display: flex;
		block-size: var(--workspace-directory-row-height);
		align-items: center;
		gap: 6px;
		padding-inline: 6px;
		border-radius: 7px;
		color: var(--ui-text);
		font-size: 12.5px;
		cursor: pointer;
	}
	.workspace-directory-option[data-parent],
	.workspace-directory-option[data-disabled] {
		color: var(--ui-muted);
	}
	.workspace-directory-option[data-parent] {
		letter-spacing: 0.06em;
	}
	.workspace-directory-option[data-disabled] {
		cursor: default;
	}
	@media (hover: hover) {
		.workspace-directory-option:hover:not([data-disabled]) {
			background: color-mix(in srgb, var(--ui-text) 6%, transparent);
		}
	}
	.workspace-directory-option:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
	}
	.workspace-directory-name {
		min-inline-size: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
