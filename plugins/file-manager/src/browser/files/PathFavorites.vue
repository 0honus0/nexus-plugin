<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useStorage } from '@vueuse/core';
	import { Star, Plus, Pencil, Trash2, FolderHeart, FolderOpen, Settings2, Terminal } from '@lucide/vue';
	import {
		UiButton,
		UiInput,
		UiDialog,
		UiField,
		UiEmptyState,
		UiDropdownMenu,
		UiSelect,
		type UiMenuItem,
	} from 'nexus-terminal/browser/ui';
	import type { FileManagerI18n } from '../file-manager-i18n';
	import { FavoriteInputSchema, type Favorite } from '../../shared/file-preferences-types.js';
	import { useFilePreferences } from '../file-preferences.js';
	const props = defineProps<{
		path: string;
		enabled: boolean;
		i18n: FileManagerI18n;
		navigate(path: string): Promise<string | undefined>;
		terminal?: (path: string) => Promise<boolean | undefined>;
	}>();
	const { t } = props.i18n;
	const catalog = useFilePreferences();
	const open = ref(false),
		editing = ref(false),
		saving = ref(false),
		search = ref(''),
		name = ref(''),
		remote = ref('');
	const sort = useStorage<'name' | 'recent'>('nexus.workspace.favorites.sort', 'name');
	const collator = computed(() => new Intl.Collator(props.i18n.language.value, { numeric: true }));
	const selected = ref<Favorite>();
	const favorites = computed(() =>
		[...catalog.favorites.value].sort(
			(a, b) =>
				(sort.value === 'recent' ? (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) : 0) ||
				collator.value.compare(a.name, b.name),
		),
	);
	const items = computed(() =>
		favorites.value.filter((item) => (item.name + item.path).toLowerCase().includes(search.value.toLowerCase())),
	);
	const draft = computed(() =>
		FavoriteInputSchema.safeParse({
			name: name.value.trim() || remote.value.split('/').filter(Boolean).at(-1) || '/',
			path: remote.value,
		}),
	);
	const starred = computed(() => favorites.value.some((item) => item.path === props.path));
	const menuItems = computed<UiMenuItem[]>(() => [
		...favorites.value.map((item) => ({
			id: 'favorite:' + item.id,
			label: item.name,
			icon: item.path === props.path ? Star : FolderOpen,
		})),
		{
			id: 'save',
			label: t('tools.savePath'),
			icon: Plus,
			separatorBefore: favorites.value.length > 0,
		},
		{ id: 'manage', label: t('tools.manageFavorites'), icon: Settings2 },
	]);

	function select(id: string) {
		if (id === 'save') edit();
		else if (id === 'manage') manage();
		else {
			const favorite = favorites.value.find((item) => 'favorite:' + item.id === id);
			if (favorite) void visit(favorite);
		}
	}

	async function visit(item: Favorite, terminal = false) {
		const opened = terminal ? await props.terminal?.(item.path) : await props.navigate(item.path);
		if (!opened) return;
		open.value = false;
		await catalog.useFavorite(item.id);
	}

	function edit(item?: Favorite) {
		item ??= catalog.favorites.value.find((value) => value.path === props.path);
		selected.value = item;
		name.value = item?.name ?? props.path.split('/').filter(Boolean).at(-1) ?? '/';
		remote.value = item?.path ?? props.path;
		editing.value = true;
	}

	async function save() {
		const input = draft.value;
		if (!input.success || saving.value) return;
		saving.value = true;
		try {
			if (!catalog.favoritesLoaded.value) await catalog.refreshFavorites();
			if (!catalog.favoritesLoaded.value || !editing.value) return;
			const item = selected.value ?? favorites.value.find((favorite) => favorite.path === input.data.path);
			if (await catalog.save(input.data, item)) editing.value = false;
		} finally {
			saving.value = false;
		}
	}

	function manage() {
		if (props.enabled) open.value = true;
	}
</script>
<template>
	<UiDropdownMenu :items="menuItems" :disabled="!enabled" align="start" @select="select">
		<UiButton
			type="button"
			appearance="ghost"
			icon-only
			:aria-label="t('tools.favorites')"
			:title="t('tools.favorites')"
			:tone="starred ? 'primary' : 'neutral'"
			:disabled="!enabled"
			><Star :size="16" :fill="starred ? 'currentColor' : 'none'"
		/></UiButton>
	</UiDropdownMenu>
	<UiDialog :open="open" :title="t('tools.favorites')" :close-label="t('close')" @update:open="open = $event">
		<div class="file-favorites">
			<div class="file-favorites-toolbar">
				<UiInput
					v-model="search"
					:placeholder="t('tools.searchFavorites')"
					:aria-label="t('tools.searchFavorites')"
				/><UiButton @click="edit()"><Plus :size="16" />{{ t('tools.savePath') }}</UiButton>
			</div>
			<UiSelect
				:model-value="sort"
				:aria-label="t('tools.sort')"
				:options="[
					{ value: 'name', label: t('tools.name') },
					{ value: 'recent', label: t('tools.recent') },
				]"
				@update:model-value="sort = $event === 'recent' ? 'recent' : 'name'"
			/>
			<div class="file-favorites-list">
				<article v-for="item in items" :key="item.id" class="file-favorites-row">
					<button class="file-favorites-main" :data-ui-tooltip="item.path" @click="visit(item)">
						<span><FolderHeart :size="20" /></span
						><span
							><strong>{{ item.name }}</strong
							><code>{{ item.path }}</code></span
						>
					</button>
					<UiButton
						v-if="terminal"
						appearance="ghost"
						icon-only
						:aria-label="t('tools.favoriteTerminal', { name: item.name })"
						:title="t('tools.favoriteTerminal', { name: item.name })"
						@click="visit(item, true)"
						><Terminal :size="15"
					/></UiButton>
					<UiButton
						appearance="ghost"
						icon-only
						:aria-label="t('tools.editNamed', { name: item.name })"
						:disabled="catalog.busy.value"
						@click="edit(item)"
						><Pencil :size="15"
					/></UiButton>
					<UiButton
						appearance="ghost"
						icon-only
						:aria-label="t('tools.removeNamed', { name: item.name })"
						:disabled="catalog.busy.value"
						@click="catalog.remove(item)"
						><Trash2 :size="15"
					/></UiButton>
				</article>
				<UiEmptyState
					v-if="!items.length && catalog.favoritesLoaded.value"
					:icon="FolderOpen"
					:title="t('tools.noFavorites')"
				/>
			</div>
		</div>
	</UiDialog>
	<UiDialog
		:open="editing"
		:title="t('tools.editFavorite')"
		:close-label="t('close')"
		:close-disabled="saving"
		@update:open="!saving && (editing = $event)"
	>
		<div class="file-favorite-form">
			<UiField :label="t('tools.name')" v-slot="field"
				><UiInput v-model="name" :id="field.id" :disabled="saving" /></UiField
			><UiField :label="t('path')" v-slot="field"
				><UiInput v-model="remote" :id="field.id" :disabled="saving"
			/></UiField>
		</div>
		<template #footer
			><UiButton :disabled="saving" @click="editing = false">{{ t('cancel') }}</UiButton
			><UiButton tone="primary" :loading="saving" :disabled="!draft.success" @click="save">{{
				t('tools.save')
			}}</UiButton></template
		>
	</UiDialog>
</template>

<style scoped>
	.file-favorites {
		display: flex;
		flex-direction: column;
		gap: 16px;
		min-height: 200px;
	}
	.file-favorites-toolbar {
		display: flex;
		gap: 8px;
		align-items: center;
	}
	.file-favorites-toolbar > :deep([data-ui='input']) {
		flex: 1;
		min-width: 0;
	}
	.file-favorites-list {
		min-height: 0;
		overflow: auto;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.file-favorites-row {
		display: flex;
		align-items: center;
		gap: 4px;
		border-bottom: 1px solid var(--ui-border);
		padding-block: 4px;
	}
	.file-favorites-main {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		flex: 1;
		padding: 4px;
		border: 0;
		background: none;
		color: inherit;
		cursor: pointer;
		text-align: left;
	}
	.file-favorites-main:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
		border-radius: 9px;
	}
	.file-favorites-main > span:last-child {
		min-width: 0;
	}
	.file-favorites-main strong,
	.file-favorites-main code {
		display: block;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.file-favorites-main strong {
		font-size: 14px;
		font-weight: 500;
	}
	.file-favorites-main code {
		margin-top: 4px;
		font-size: 13px;
		color: var(--ui-muted);
	}
	.file-favorite-form {
		display: flex;
		flex-direction: column;
		gap: 14px;
	}
	@media (max-width: 379px) {
		.file-favorites-toolbar {
			display: grid;
			grid-template-columns: minmax(0, 1fr);
		}
		.file-favorites-main > span:first-child {
			display: none;
		}
	}
</style>
