<script setup lang="ts">
	import type { CatalogUiApi } from '@nexus-terminal/ui/ui-api';

	import { useI18n } from 'vue-i18n';
	import { computed, onMounted, ref, watch } from 'vue';
	import { messages } from './messages.js';
	import {
		Server,
		Terminal,
		Monitor,
		PanelsTopLeft,
		Search,
		Plus,
		Copy,
		Trash2,
		ListChecks,
		FileUp,
	} from '@lucide/vue';
	import { UiInput, UiButton, UiEmptyState, UiDialog, UiLoadingTiles } from 'nexus-terminal/browser/ui';
	import type { PluginWindowProps } from 'nexus-terminal/browser';

	import type { Connection } from '../shared/connection-types';
	import { useConnections } from './connections-view.js';
	import ConnectionBatch from './ConnectionBatch.vue';
	import ConnectionEditor from './ConnectionEditor.vue';
	const props = defineProps<PluginWindowProps & { ui: CatalogUiApi }>();
	const { t, n, locale } = useI18n({ useScope: 'local', messages });
	const dateFormatter = computed(
		() => new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: '2-digit', day: '2-digit' }),
	);

	const client = useConnections();
	const { catalog, loaded, requests, credentials, network } = client;
	const loading = computed(() => requests.value > 0);
	const { signal } = props.view;
	const { log } = props.context.app;
	const catalogScroll = ref<HTMLElement>();
	const UiVirtualGrid = props.ui.getUiVirtualGrid();
	const UiCard = props.ui.getUiCard();
	const { retry, rememberOpener, onDialogCloseFocus, afterDelete } = props.ui.useCatalogFocus(signal);

	function refresh() {
		return client.reload(signal);
	}

	const searchInput = ref<InstanceType<typeof UiInput>>();
	const search = ref(''),
		editor = ref<{
			connection?: Connection;
			duplicate?: boolean;
		}>(),
		pending = ref<Connection>(),
		deleting = ref(false);
	const icons = { ssh: Terminal, rdp: Monitor, vnc: PanelsTopLeft };
	const query = computed(() => search.value.trim().toLocaleLowerCase());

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
		(api, _previous, onCleanup) => {
			if (!api || api.loaded.value) return;
			const controller = new AbortController();
			onCleanup(() => controller.abort());
			const active = AbortSignal.any([signal, controller.signal]);

			const run = () => api.refresh(active);

			void run().catch(() => {
				if (!active.aborted)
					log.report({
						level: 'error',
						code: 'CREDENTIALS_CATALOG_UNAVAILABLE',
						userVisible: true,
						retry: { signal: active, run },
					});
			});
		},
		{ immediate: true },
	);

	const searchable = computed(() => {
		const formatter = network.value;
		if (!formatter) return [];
		// Count before filtering so each action keeps its accessible name during a search.
		const counts = new Map<string, number>();
		for (const { name } of catalog.value.connections) counts.set(name, (counts.get(name) ?? 0) + 1);
		return catalog.value.connections.map((item) => {
			const user = username(item);
			const { address, prefix } = formatter.formatAddress(item, user);
			const actionName = counts.get(item.name) === 1 ? item.name : item.name + ' · ' + address;
			const terms = [item.name, item.host, user, address, ...item.tags].map((term) => term.toLocaleLowerCase());
			return { item, address, prefix, actionName, terms };
		});
	});
	const filtered = computed(() =>
		searchable.value.filter(({ terms }) => !query.value || terms.some((term) => term.includes(query.value))),
	);
	const groups = computed(
		() =>
			network.value?.groupByTags(filtered.value, ({ item }) => item.tags) ??
			new Map<string, typeof filtered.value>(),
	);

	onMounted(() => {
		if (!loaded.value) void refresh();
	});

	function clearSearch() {
		search.value = '';
		searchInput.value?.focus();
	}

	function edit(connection?: Connection, duplicate?: boolean) {
		rememberOpener();
		editor.value = { connection, duplicate };
	}

	const batch = ref<{ importing: boolean; items: Connection[] }>();

	function openBatch(importing: boolean) {
		rememberOpener();
		batch.value = { importing, items: filtered.value.map(({ item }) => item) };
	}

	function confirmDelete(item: Connection) {
		rememberOpener();
		pending.value = item;
	}

	async function remove() {
		if (!pending.value || deleting.value || signal.aborted) return;
		deleting.value = true;
		try {
			const id = pending.value.id;
			await client.remove(id, props.view);
			if (signal.aborted) return;
			await afterDelete(() => {
				pending.value = undefined;
				return refresh();
			});
		} catch (cause) {
			client.report(cause, signal);
		} finally {
			deleting.value = false;
		}
	}
</script>
<template>
	<section ref="catalogRoot" class="connections-app plugin-catalog" :aria-label="t('title')" data-ui-selection="none">
		<header v-if="!loaded || catalog.connections.length" class="plugin-catalog__header">
			<div class="plugin-catalog__tools">
				<div class="plugin-catalog__search">
					<UiInput
						ref="searchInput"
						data-catalog-focus="search"
						v-model="search"
						:placeholder="t('searchShort')"
						:aria-label="t('search')"
					>
						<template #leading><Search :size="16" aria-hidden="true" /></template>
					</UiInput>
				</div>
			</div>
			<div class="plugin-catalog__actions">
				<UiButton
					v-if="loaded"
					appearance="soft"
					icon-only
					:aria-label="t('batch.import')"
					:title="t('batch.import')"
					@click="openBatch(true)"
				>
					<FileUp :size="18" aria-hidden="true" />
				</UiButton>
				<UiButton
					v-if="loaded"
					appearance="soft"
					icon-only
					:disabled="!filtered.length"
					:aria-label="t('batch.title')"
					:title="t('batch.title')"
					@click="openBatch(false)"
				>
					<ListChecks :size="18" aria-hidden="true" />
				</UiButton>
				<UiButton
					appearance="tinted"
					tone="primary"
					icon-only
					:aria-label="t('add')"
					:title="t('add')"
					@click="edit()"
				>
					<Plus :size="20" aria-hidden="true" />
				</UiButton>
			</div>
		</header>
		<div
			ref="catalogScroll"
			class="connections-list plugin-catalog__list"
			:data-empty="(loaded && !groups.size) || undefined"
			:data-loading="(!loaded && loading) || undefined"
			:aria-busy="loading"
		>
			<UiVirtualGrid
				v-show="groups.size"
				:groups="groups"
				:scroll-element="catalogScroll"
				:item-key="(entry) => entry.item.id"
				:min-width="312"
				:ungrouped="t('ungrouped')"
				:query="query"
				:format-count="n"
			>
				<template #item="{ item: { item, address, prefix, actionName } }">
					<UiCard
						class="connections-card plugin-catalog__card"
						:data-type="item.type"
						:title="item.name"
						:action-label="t('edit') + ' · ' + actionName + ' · ' + t('types.' + item.type)"
						:icon="icons[item.type]"
						:tone="item.type === 'ssh' ? 'primary' : item.type === 'rdp' ? 'success' : 'neutral'"
						@select="edit(item)"
					>
						<template #title-end>
							<span class="connections-card__badge">{{ t('types.' + item.type) }}</span>
						</template>
						<template #description>
							<span
								class="connections-card__address"
								:title="address + ' · ' + dateFormatter.format(item.updatedAt)"
							>
								<span>{{ prefix }}</span><span>:{{ item.port }}</span>
							</span>
						</template>
						<template #actions>
							<UiButton
								appearance="subtle"
								density="compact"
								icon-only
								:title="t('duplicate')"
								:aria-label="t('duplicate') + ' · ' + actionName"
								@click="edit(item, true)"
							>
								<Copy :size="15" aria-hidden="true" />
							</UiButton>
							<UiButton
								appearance="subtle"
								density="compact"
								tone="danger"
								icon-only
								:title="t('delete')"
								:aria-label="t('delete') + ' · ' + actionName"
								@click="confirmDelete(item)"
								><Trash2 :size="15" aria-hidden="true"
							/></UiButton>
						</template>
					</UiCard>
				</template>
			</UiVirtualGrid>
			<UiLoadingTiles v-if="!loaded && loading" class="plugin-catalog__empty" :label="t('loadingConnections')" />
			<UiEmptyState
				v-if="!loaded && !loading"
				class="plugin-catalog__empty"
				:icon="Server"
				:title="t('notices.CONNECTIONS_CATALOG_UNAVAILABLE')"
			>
				<UiButton data-catalog-focus="retry" @click="(event: MouseEvent) => retry(event, refresh)">{{
					t('reload')
				}}</UiButton>
			</UiEmptyState>
			<UiEmptyState
				class="plugin-catalog__empty"
				v-if="loaded && !groups.size"
				:icon="catalog.connections.length ? Search : Server"
				:title="t(catalog.connections.length ? 'noResults' : 'empty')"
				:description="catalog.connections.length ? undefined : t('emptyHint')"
				:raised="!catalog.connections.length"
			>
				<template v-if="!catalog.connections.length">
					<UiButton tone="primary" data-catalog-focus="add" @click="edit()">
						<template #leading><Plus :size="15" /></template>{{ t('add') }}
					</UiButton>
					<UiButton appearance="soft" @click="openBatch(true)">
						<template #leading><FileUp :size="15" /></template>{{ t('batch.import') }}
					</UiButton>
				</template>
				<UiButton v-else-if="query" appearance="soft" @click="clearSearch">
					{{ t('clearSearch') }}
				</UiButton>
			</UiEmptyState>
		</div>
	</section>
	<ConnectionBatch
		v-if="batch"
		:items="batch.items"
		:importing="batch.importing"
		:view="view"
		@close="batch = undefined"
		@close-auto-focus="onDialogCloseFocus"
	/>
	<ConnectionEditor
		v-if="editor && credentials"
		:key="editor.connection?.id ?? 'new'"
		:connection="editor.connection"
		:duplicate="editor.duplicate"
		:signal="signal"
		:view="view"
		@close="editor = undefined"
		@saved="editor = undefined"
		@close-auto-focus="onDialogCloseFocus"
	/>
	<UiDialog
		:open="!!pending"
		@close-auto-focus="onDialogCloseFocus"
		:title="t('deleteTitle')"
		:description="pending ? t('deleteDescription', { name: pending.name }) : ''"
		:close-label="t('close')"
		size="sm"
		:close-disabled="deleting"
		@update:open="
			(value) => {
				if (!value && !deleting) pending = undefined;
			}
		"
	>
		<div v-if="pending" class="connections-delete-address">
			<span>{{ t('types.' + pending.type) }}</span>
			<bdi dir="ltr" data-ui-selection="text">{{ network?.formatEndpoint(pending) }}</bdi>
		</div>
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
