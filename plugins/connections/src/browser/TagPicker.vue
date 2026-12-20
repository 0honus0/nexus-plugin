<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { computed, ref, watchEffect } from 'vue';
	import { Check, Plus, Trash2, X } from '@lucide/vue';
	import { UiButton, UiDialog } from 'nexus-terminal/browser/ui';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import type { Tag } from '../shared/connection-types';
	import { useConnections } from './connections-view.js';
	const selected = defineModel<string[]>({ required: true });
	const props = defineProps<{
		tags: Tag[];
		inputId: string;
		inputDescribedBy?: string;
		disabled?: boolean;
		signal: AbortSignal;
		view: PluginWindowApi;
	}>();
	const emit = defineEmits<{
		overlayChange: [open: boolean];
		removed: [name: string];
	}>();
	const { t } = useI18n({ useScope: 'parent' });
	const client = useConnections();
	const query = ref(''),
		open = ref(false),
		pending = ref<Tag>(),
		deleting = ref(false);
	watchEffect(() => emit('overlayChange', open.value || !!pending.value));
	if (!client.ui.value) throw new Error('CONNECTIONS_CONTEXT_MISSING');
	const UiCombobox = client.ui.value.getUiCombobox();

	const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();

	const saved = computed(() => new Map(props.tags.map((tag) => [tag.name, tag])));
	const names = computed(() => [...new Set([...saved.value.keys(), ...selected.value])]);
	const create = computed(() => {
		const name = query.value.trim();
		return name && name.length <= 40 && !names.value.some((value) => normalize(value) === normalize(name))
			? name
			: undefined;
	});
	const choices = computed(() => {
		const options = names.value.map((name) => ({ value: name, label: name }));
		if (create.value) options.push({ value: create.value, label: t('createTag', { name: create.value }) });
		return options;
	});

	function updated() {
		query.value = '';
		open.value = false;
	}

	function confirmDelete(name: string) {
		const tag = saved.value.get(name);
		if (!tag) return;
		open.value = false;
		pending.value = tag;
	}

	async function remove() {
		if (!pending.value || deleting.value) return;
		const tag = pending.value;
		deleting.value = true;
		try {
			await client.removeTag(tag.id, props.view);
			if (props.signal.aborted) return;
			selected.value = selected.value.filter((name) => name !== tag.name);
			try {
				await client.refresh(props.signal);
				if (!props.signal.aborted) emit('removed', tag.name);
			} finally {
				// DELETE already succeeded even if the following read fails.
				pending.value = undefined;
			}
		} catch (cause) {
			client.report(cause, props.signal);
		} finally {
			deleting.value = false;
		}
	}
</script>
<template>
	<div class="connections-tag-picker">
		<div v-if="selected.length" class="connections-tag-selection">
			<span v-for="name in selected" :key="name" class="connections-tag"
				>{{ name
				}}<button
					type="button"
					:disabled="disabled"
					:aria-label="t('detachTag', { name })"
					:data-ui-tooltip="t('detachTag', { name })"
					@click="selected = selected.filter((value) => value !== name)"
				>
					<X :size="15" aria-hidden="true" /></button
			></span>
		</div>
		<UiCombobox
			v-model="selected"
			v-model:open="open"
			v-model:query="query"
			:input-id="inputId"
			:described-by="inputDescribedBy"
			:label="t('tags')"
			:placeholder="t('tagPlaceholder')"
			:maxlength="40"
			:options="choices"
			:disabled="disabled"
			multiple
			@update:model-value="updated"
		>
			<template #option="{ option }">
				<Plus v-if="option.value === create" :size="15" aria-hidden="true" />
				<span class="connections-tag-option" :class="{ 'connections-tag-create': option.value === create }">{{
					option.label
				}}</span>
				<Check v-if="selected.includes(option.value)" :size="14" aria-hidden="true" />
			</template>
			<template #actions="{ option }">
				<UiButton
					v-if="saved.has(option.value)"
					type="button"
					tone="danger"
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="t('removeTag', { name: option.value })"
					:title="t('removeTag', { name: option.value })"
					@pointerdown.stop.prevent
					@click.stop="confirmDelete(option.value)"
				>
					<Trash2 :size="14" />
				</UiButton>
			</template>
			<template #empty
				><div class="connections-tag-empty" role="status">{{ t('noTags') }}</div></template
			>
		</UiCombobox>
	</div>
	<UiDialog
		:open="!!pending"
		:title="t('tagDeleteTitle')"
		:description="pending ? t('tagDeleteDescription', { name: pending.name, count: pending.count }) : ''"
		:close-label="t('close')"
		size="sm"
		:close-disabled="deleting"
		@update:open="
			(value) => {
				if (!value && !deleting) pending = undefined;
			}
		"
	>
		<template #footer
			><UiButton :disabled="deleting" @click="pending = undefined">{{ t('cancel') }}</UiButton
			><UiButton
				tone="danger"
				appearance="solid"
				:loading="deleting"
				loading-animation="spinner"
				@click="remove"
				>{{ t('delete') }}</UiButton
			></template
		>
	</UiDialog>
</template>
