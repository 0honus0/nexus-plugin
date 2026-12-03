<script setup lang="ts">
	import '../../../../shared/browser/styles/catalog.css';
	import { useI18n } from 'vue-i18n';
	import { computed, onMounted, ref, watch, watchEffect, type Ref } from 'vue';
	import { messages } from './messages.js';
	import {
		Activity,
		Server,
		Terminal,
		Monitor,
		ScreenShare,
		Search,
		Plus,
		RefreshCw,
		Copy,
		Trash2,
	} from '@lucide/vue';
	import { UiInput, UiButton, UiCard, UiEmptyState, UiDialog, UiSelect } from 'nexus-terminal/browser/ui';
	import type { PluginWindowProps } from 'nexus-terminal/browser';
	import { ConnectionTypeSchema, type Connection, type ConnectionEditorRequest } from '../shared/connection-types';
	import { useConnections } from './connections-view.js';
	import { connectionAddress } from './connection-presentation';
	import ConnectionEditor from './ConnectionEditor.vue';
	import ConnectionTestDialog from './ConnectionTestDialog.vue';
	import type { ConnectionTestInput } from '../shared/connection-http-types.js';
	const props = defineProps<PluginWindowProps & { label: Ref<string> }>();
	const { t, n } = useI18n({ useScope: 'local', messages });
	watchEffect(() => (props.label.value = t('title')));
	const client = useConnections();
	const { catalog, loaded, requests, credentials } = client;
	const loading = computed(() => requests.value > 0);
	const { signal } = props.view;

	async function refresh() {
		try {
			await client.refresh(signal);
		} catch (cause) {
			client.report(cause, signal);
		}
	}

	async function refreshAll() {
		await Promise.all([
			refresh(),
			credentials.value?.refresh(signal).catch((cause) => client.report(cause, signal)),
		]);
	}

	const search = ref(''),
		type = ref('all'),
		selectedTag = ref('all'),
		editor = ref<{
			connection?: Connection;
			duplicate?: boolean;
			reason?: ConnectionEditorRequest['reason'];
		}>(),
		pending = ref<Connection>(),
		deleting = ref(false);
	const testing = ref<ConnectionTestInput>();

	function testConnection({ id, createdAt: _createdAt, updatedAt: _updatedAt, ...connection }: Connection) {
		testing.value = { connection, connectionId: id };
	}

	watch(
		[client.editorRequest, editor, () => props.view.state.value.focused],
		([request, current, focused]) => {
			if (!request || !focused) return;
			// 另一个编辑器已有草稿时，把导航请求留到该草稿关闭后。
			if (current && (current.duplicate || current.connection?.id !== request.connectionId)) return;

			const connection = catalog.value.connections.find(({ id }) => id === request.connectionId);
			client.clearEditorRequest(request);
			if (connection)
				editor.value = current
					? { ...current, reason: request.reason }
					: { connection, reason: request.reason };
		},
		{ immediate: true },
	);

	const tag = computed({
		get: () => (catalog.value.tags.some((item) => item.id === selectedTag.value) ? selectedTag.value : 'all'),

		set: (value: string) => {
			selectedTag.value = value;
		},
	});
	const icons = { ssh: Terminal, rdp: Monitor, vnc: ScreenShare };
	const typeOptions = computed(() => [
		{ value: 'all', label: t('allTypes') },
		...ConnectionTypeSchema.options.map((value) => ({ value, label: t('types.' + value) })),
	]);
	const tagSelectOptions = computed(() => [
		{ value: 'all', label: t('allTags') },
		...catalog.value.tags.map(({ id, name }) => ({ value: id, label: name })),
	]);
	const activeTagName = computed(() => catalog.value.tags.find((item) => item.id === tag.value)?.name);
	const hasFilters = computed(() => Boolean(search.value.trim() || type.value !== 'all' || tag.value !== 'all'));

	function clearFilters() {
		search.value = '';
		type.value = 'all';
		tag.value = 'all';
	}

	const usernames = computed(() => new Map(credentials.value?.items.value.map(({ id, username }) => [id, username])));

	function username(item: Connection): string {
		return item.type === 'vnc'
			? ''
			: item.credentialId
				? (usernames.value.get(item.credentialId) ?? '')
				: item.username;
	}

	watch(
		credentials,
		(api) => {
			if (api && !api.loaded.value) void api.refresh(signal).catch((cause) => client.report(cause, signal));
		},
		{ immediate: true },
	);

	const searchable = computed(() =>
		catalog.value.connections.map((item) => {
			const user = username(item);
			const address = connectionAddress({ host: item.host, port: item.port, username: user });
			return { item, address, terms: [item.name, item.host, user, address].map((term) => term.toLowerCase()) };
		}),
	);
	const entries = computed(() => {
		const query = search.value.trim().toLowerCase();
		const name = activeTagName.value;
		return searchable.value.filter(
			({ item, terms }) =>
				(type.value === 'all' || item.type === type.value) &&
				(!name || item.tags.includes(name)) &&
				(!query || terms.some((term) => term.includes(query))),
		);
	});

	function openDesktop(item: Connection) {
		try {
			client.openDesktop(item.id);
		} catch (cause) {
			client.report(cause, signal);
		}
	}

	onMounted(() => {
		if (!loaded.value) void refresh();
	});

	async function saved() {
		editor.value = undefined;
		await refresh();
	}

	async function remove() {
		if (!pending.value || deleting.value || signal.aborted) return;
		deleting.value = true;
		try {
			const id = pending.value.id;
			await client.remove(id, props.view);
			if (signal.aborted) return;
			pending.value = undefined;
			await refresh();
		} catch (cause) {
			client.report(cause, signal);
		} finally {
			deleting.value = false;
		}
	}
</script>
<template>
	<section class="connections-app plugin-catalog" :aria-label="t('title')" data-ui-selection="none">
		<header class="plugin-catalog__header">
			<div class="plugin-catalog__identity">
				<h2>{{ t('catalogTitle') }}</h2>
				<span
					v-if="loaded"
					class="plugin-catalog__count"
					:aria-label="t('catalogCount', { shown: entries.length, total: catalog.connections.length })"
				>
					{{ n(entries.length)
					}}<template v-if="entries.length !== catalog.connections.length">
						/ {{ n(catalog.connections.length) }}</template
					>
				</span>
			</div>
			<div v-if="!loaded || catalog.connections.length" class="plugin-catalog__tools">
				<div class="plugin-catalog__search">
					<UiInput v-model="search" :placeholder="t('searchShort')" :aria-label="t('search')"
						><template #leading><Search :size="16" /></template
					></UiInput>
					<UiButton
						appearance="soft"
						icon-only
						:loading="loading"
						loading-animation="icon"
						:aria-label="t('refresh')"
						@click="refreshAll"
						><RefreshCw :size="16"
					/></UiButton>
				</div>
				<UiSelect
					v-model="type"
					class="connections-type-filter"
					:options="typeOptions"
					:aria-label="t('type')"
				/>
				<UiSelect
					v-if="catalog.tags.length"
					v-model="tag"
					class="connections-tag-filter"
					:options="tagSelectOptions"
					:aria-label="t('tags')"
				/>
			</div>
			<div v-if="!loaded || catalog.connections.length" class="plugin-catalog__actions">
				<UiButton
					class="plugin-catalog__add"
					tone="primary"
					appearance="soft"
					icon-only
					:aria-label="t('add')"
					:title="t('add')"
					@click="editor = {}"
				>
					<Plus :size="20" aria-hidden="true" />
				</UiButton>
			</div>
		</header>
		<div
			class="connections-list plugin-catalog__list"
			:data-first="(loaded && !catalog.connections.length) || undefined"
			:aria-busy="loading"
		>
			<UiCard
				v-for="{ item, address } in entries"
				:key="item.id"
				class="connections-card plugin-catalog__card"
				:data-type="item.type"
				:title="item.name"
				:description="address"
				:action-label="t('edit') + ' · ' + item.name"
				:icon="icons[item.type]"
				:tone="item.type === 'ssh' ? 'primary' : item.type === 'rdp' ? 'success' : 'neutral'"
				@select="editor = { connection: item }"
			>
				<template #title-end>
					<span class="connections-type" :data-type="item.type">{{ t('types.' + item.type) }}</span>
				</template>
				<template #footer>
					<div class="connections-card__toolbar">
						<UiButton
							v-if="item.type === 'ssh'"
							appearance="ghost"
							:aria-label="t('test.title') + ' · ' + item.name"
							@click="testConnection(item)"
						>
							<template #leading><Activity :size="15" /></template>{{ t('test.title') }}
						</UiButton>
						<UiButton
							v-if="item.type !== 'ssh' && client.desktopAvailable.value"
							appearance="ghost"
							:aria-label="t('openDesktop') + ' · ' + item.name"
							@click="openDesktop(item)"
						>
							<template #leading><Monitor :size="15" /></template>{{ t('openDesktop') }}
						</UiButton>
						<UiButton
							appearance="ghost"
							:icon-only="item.type === 'ssh' || client.desktopAvailable.value"
							:title="t('duplicate')"
							:aria-label="t('duplicate') + ' · ' + item.name"
							@click="editor = { connection: item, duplicate: true }"
						>
							<Copy :size="16" />
							<span v-if="item.type !== 'ssh' && !client.desktopAvailable.value">{{
								t('duplicate')
							}}</span>
						</UiButton>
						<UiButton
							appearance="ghost"
							tone="danger"
							icon-only
							:title="t('delete')"
							:aria-label="t('delete') + ' · ' + item.name"
							@click="pending = item"
							><Trash2 :size="16"
						/></UiButton>
					</div>
				</template>
			</UiCard>
			<UiEmptyState
				class="connections-empty plugin-catalog__empty"
				v-if="loaded && !entries.length"
				:icon="catalog.connections.length ? Search : Server"
				:title="t(catalog.connections.length ? 'noResults' : 'empty')"
				:description="t(catalog.connections.length ? 'noResultsHint' : 'emptyHint')"
			>
				<UiButton v-if="!catalog.connections.length" tone="primary" appearance="solid" @click="editor = {}">
					<template #leading><Plus :size="15" /></template>{{ t('add') }}
				</UiButton>
				<UiButton v-else-if="hasFilters" appearance="soft" @click="clearFilters">
					{{ t('clearFilters') }}
				</UiButton>
			</UiEmptyState>
		</div>
	</section>
	<ConnectionEditor
		v-if="editor"
		:key="editor.connection?.id ?? 'new'"
		:connection="editor.connection"
		:duplicate="editor.duplicate"
		:reason="editor.reason"
		:signal="signal"
		:view="view"
		@close="editor = undefined"
		@saved="saved"
	/>
	<ConnectionTestDialog v-if="testing" :request="testing" :view="view" @close="testing = undefined" />
	<UiDialog
		:open="!!pending"
		:title="t('deleteTitle')"
		:description="pending ? t('deleteDescription', { name: pending.name }) : ''"
		:close-label="t('close')"
		size="sm"
		:close-disabled="deleting"
		@update:open="
			(value) => {
				if (!value) pending = undefined;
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
