<script setup lang="ts">
	import '../../../../shared/browser/styles/catalog.css';
	import { useI18n } from 'vue-i18n';
	import { computed, onMounted, ref, shallowReactive, watch, watchEffect, type Ref } from 'vue';
	import { messages } from './messages.js';
	import {
		Activity,
		Server,
		Terminal,
		Monitor,
		PanelsTopLeft,
		Search,
		Plus,
		RefreshCw,
		Copy,
		Trash2,
	} from '@lucide/vue';
	import { UiInput, UiButton, UiCard, UiEmptyState, UiDialog, UiSelect } from 'nexus-terminal/browser/ui';
	import type { PluginWindowProps } from 'nexus-terminal/browser';
	import type { Connection } from '../shared/connection-types';
	import { useConnections } from './connections-view.js';
	import { connectionAddress } from './connection-presentation';
	import ConnectionEditor from './ConnectionEditor.vue';
	import ConnectionTest from './ConnectionTest.vue';
	import type { ConnectionTestInput } from '../shared/connection-http-types.js';
	const props = defineProps<PluginWindowProps & { label: Ref<string> }>();
	const { t, locale } = useI18n({ useScope: 'local', messages });
	const dateFormatter = computed(
		() => new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: '2-digit', day: '2-digit' }),
	);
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
		selectedTag = ref('all'),
		editor = ref<{
			connection?: Connection;
			duplicate?: boolean;
		}>(),
		pending = ref<Connection>(),
		deleting = ref(false);
	const testing = shallowReactive(new Map<string, ConnectionTestInput>());

	function testConnection({ id, createdAt: _createdAt, updatedAt: _updatedAt, ...connection }: Connection) {
		if (!signal.aborted && !testing.has(id)) testing.set(id, { connection, connectionId: id });
	}

	watch(
		[client.editorRequest, editor, () => props.view.state.value.focused],
		([request, current, focused]) => {
			if (!request || !focused) return;
			// 另一个编辑器已有草稿时，把导航请求留到该草稿关闭后。
			if (current && (current.duplicate || current.connection?.id !== request.connectionId)) return;

			const connection = catalog.value.connections.find(({ id }) => id === request.connectionId);
			client.clearEditorRequest(request);
			if (connection && !current) editor.value = { connection };
		},
		{ immediate: true },
	);

	const icons = { ssh: Terminal, rdp: Monitor, vnc: PanelsTopLeft };
	const tagSelectOptions = computed(() => [
		{ value: 'all', label: t('allTags') },
		...catalog.value.tags.map(({ id, name }) => ({ value: id, label: name })),
		{ value: 'untagged', label: t('untagged') },
	]);
	const tag = computed({
		get: () =>
			tagSelectOptions.value.some(({ value }) => value === selectedTag.value) ? selectedTag.value : 'all',

		set: (value: string) => {
			selectedTag.value = value;
		},
	});
	const activeTagName = computed(() => catalog.value.tags.find((item) => item.id === tag.value)?.name);
	const hasFilters = computed(() => Boolean(search.value.trim() || tag.value !== 'all'));

	function clearFilters() {
		search.value = '';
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
		const untagged = tag.value === 'untagged';
		return searchable.value.filter(
			({ item, terms }) =>
				(untagged ? item.tags.length === 0 : !name || item.tags.includes(name)) &&
				(!query || terms.some((term) => term.includes(query))),
		);
	});

	onMounted(() => {
		if (!loaded.value) void refresh();
	});

	async function saved() {
		const current = editor.value;
		if (current?.connection && !current.duplicate) testing.delete(current.connection.id);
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
			testing.delete(id);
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
		<header v-if="!loaded || catalog.connections.length" class="plugin-catalog__header">
			<div class="plugin-catalog__tools">
				<div class="plugin-catalog__search">
					<UiInput v-model="search" :placeholder="t('searchShort')" :aria-label="t('search')">
						<template #leading><Search :size="16" aria-hidden="true" /></template>
						<template #trailing>
							<UiButton
								class="connections-refresh"
								appearance="ghost"
								icon-only
								:loading="loading"
								loading-animation="icon"
								:aria-label="t('refresh')"
								:title="t('refresh')"
								@click="refreshAll"
								><RefreshCw :size="16" aria-hidden="true"
							/></UiButton>
						</template>
					</UiInput>
				</div>
				<UiSelect
					v-model="tag"
					class="connections-tag-filter"
					:options="tagSelectOptions"
					:aria-label="t('filters')"
					:title="activeTagName"
				/>
			</div>
			<div class="plugin-catalog__actions">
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
			:data-single="catalog.connections.length === 1 || undefined"
			:aria-busy="loading"
		>
			<UiCard
				v-for="{ item, address } in entries"
				:key="item.id"
				class="connections-card plugin-catalog__card"
				:data-type="item.type"
				:title="item.name"
				:action-label="t('edit') + ' · ' + item.name + ' · ' + t('types.' + item.type)"
				:icon="icons[item.type]"
				:tone="item.type === 'ssh' ? 'primary' : item.type === 'rdp' ? 'success' : 'neutral'"
				@select="editor = { connection: item }"
			>
				<template #actions>
					<UiButton
						class="connections-card__test"
						appearance="soft"
						density="compact"
						icon-only
						:loading="testing.has(item.id)"
						loading-focusable
						loading-animation="spinner"
						:aria-label="t('test.title') + ' · ' + item.name"
						:title="t('test.title')"
						@click="testConnection(item)"
					>
						<Activity :size="15" aria-hidden="true" />
					</UiButton>
					<UiButton
						appearance="soft"
						density="compact"
						icon-only
						:title="t('duplicate')"
						:aria-label="t('duplicate') + ' · ' + item.name"
						@click="editor = { connection: item, duplicate: true }"
					>
						<Copy :size="15" aria-hidden="true" />
					</UiButton>
					<UiButton
						appearance="soft"
						density="compact"
						tone="danger"
						icon-only
						:title="t('delete')"
						:aria-label="t('delete') + ' · ' + item.name"
						@click="pending = item"
						><Trash2 :size="15" aria-hidden="true"
					/></UiButton>
				</template>
				<template #footer>
					<dl class="connections-card__meta">
						<div>
							<dt>{{ t('host') }}:</dt>
							<dd class="connections-card__address" :title="address">
								<span>{{ address.slice(0, address.lastIndexOf(':')) }}</span><span
									>:{{ item.port }}</span
								>
							</dd>
						</div>
						<div>
							<dt>{{ t('updatedAt') }}:</dt>
							<dd>
								<time :datetime="new Date(item.updatedAt).toISOString()">{{
									dateFormatter.format(item.updatedAt)
								}}</time>
							</dd>
						</div>
					</dl>
				</template>
			</UiCard>
			<UiEmptyState
				class="connections-empty plugin-catalog__empty"
				v-if="loaded && !entries.length"
				:icon="catalog.connections.length ? Search : Server"
				:title="t(catalog.connections.length ? 'noResults' : 'empty')"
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
		:signal="signal"
		:view="view"
		@close="editor = undefined"
		@saved="saved"
	/>
	<ConnectionTest
		v-for="[id, request] in testing"
		:key="id"
		:request="request"
		:view="view"
		@close="testing.delete(id)"
	/>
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
