<script setup lang="ts">
	import '../../../../shared/browser/styles/catalog.css';
	import { ref, computed, onMounted } from 'vue';
	import { KeyRound, LockKeyhole, Pencil, Plus, Search, Trash2 } from '@lucide/vue';
	import { UiInput, UiButton, UiCard, UiEmptyState, UiDialog, UiLoadingTiles } from 'nexus-terminal/browser/ui';
	import type { PluginWindowProps } from 'nexus-terminal/browser';
	import { readWithRetry } from '../../../../shared/browser/async/read-with-retry.mjs';
	import { useI18n } from 'vue-i18n';
	import { messages } from './messages.js';
	import type { CredentialsClient } from './credentials-client-api.js';
	import type { Credential } from '../shared/credentials-types';
	import { credentialLabels } from '../../../../shared/browser/credentials/credential-labels.js';
	import CredentialEditor from './CredentialEditor.vue';
	const props = defineProps<PluginWindowProps & { runtime: CredentialsClient }>();
	const { t, locale } = useI18n({ useScope: 'local', messages });
	const { items, loaded, pending: requests } = props.runtime;
	const labels = computed(() => credentialLabels(items.value));
	const loading = computed(() => requests.value > 0);
	const dateFormatter = computed(
		() => new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: '2-digit', day: '2-digit' }),
	);

	const searchInput = ref<InstanceType<typeof UiInput>>();
	const search = ref(''),
		type = ref('all'),
		editor = ref<{ credential?: Credential }>(),
		pending = ref<Credential>(),
		deleting = ref(false);
	const typeOptions = computed(() => [
		{ value: 'all', label: t('all') },
		{ value: 'password', label: t('tile.password') },
		{ value: 'privateKey', label: t('tile.privateKey') },
	]);
	const searchable = computed(() =>
		items.value.map((item) => ({
			item,
			label: labels.value.get(item.id) ?? item.name,
			terms: [item.name.toLowerCase(), item.username.toLowerCase()],
		})),
	);
	const entries = computed(() => {
		const query = search.value.trim().toLowerCase();
		return searchable.value.filter(
			({ item, terms }) =>
				(type.value === 'all' || item.type === type.value) &&
				(!query || terms.some((term) => term.includes(query))),
		);
	});

	function clearFilters() {
		search.value = '';
		type.value = 'all';
		searchInput.value?.focus();
	}

	function load() {
		if (loaded.value) return;
		const { signal } = props.view;
		void readWithRetry(props.context.app.log, signal, 'CREDENTIALS_CATALOG_UNAVAILABLE', () =>
			props.runtime.refresh(signal),
		);
	}

	onMounted(load);

	async function remove() {
		if (!pending.value || deleting.value || props.view.signal.aborted) return;
		deleting.value = true;
		try {
			await props.runtime.remove(pending.value.id, props.view, pending.value.updatedAt);
			pending.value = undefined;
		} catch (e) {
			props.runtime.report(e, props.view.signal);
		} finally {
			deleting.value = false;
		}
	}
</script>
<template>
	<section class="credentials-app plugin-catalog" data-ui-selection="none">
		<header v-if="!loaded || items.length" class="plugin-catalog__header">
			<div class="plugin-catalog__search">
				<UiInput
					ref="searchInput"
					type="search"
					v-model="search"
					:placeholder="t('searchShort')"
					:aria-label="t('search')"
				>
					<template #leading><Search :size="16" aria-hidden="true" /></template>
				</UiInput>
			</div>
			<div class="credentials-options" role="group" :aria-label="t('type')">
				<button
					v-for="option in typeOptions"
					:key="option.value"
					class="credentials-option"
					type="button"
					:data-ui-tooltip="option.label"
					:aria-pressed="type === option.value"
					@click="type = option.value"
				>
					{{ option.label }}
				</button>
			</div>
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
		</header>
		<div
			class="credentials-list plugin-catalog__list"
			:data-first="(loaded && !items.length) || undefined"
			:data-loading="(!loaded && loading) || undefined"
			:aria-busy="loading"
		>
			<UiCard
				v-for="{ item, label } in entries"
				:key="item.id"
				class="credentials-card plugin-catalog__card"
				:data-type="item.type"
				:description="t(item.type + 'Type')"
				:title="label"
				:action-label="t('edit') + ' · ' + label + ' · ' + item.username + ' · ' + t(item.type + 'Type')"
				:icon="item.type === 'password' ? LockKeyhole : KeyRound"
				tone="primary"
				@select="editor = { credential: item }"
			>
				<template #actions>
					<UiButton
						appearance="soft"
						density="compact"
						icon-only
						:title="t('editShort')"
						:aria-label="t('editShort') + ' · ' + label"
						@click="editor = { credential: item }"
					>
						<Pencil :size="15" aria-hidden="true" />
					</UiButton>
					<UiButton
						appearance="soft"
						density="compact"
						tone="danger"
						icon-only
						:title="t('delete')"
						:aria-label="t('delete') + ' · ' + label"
						@click="pending = item"
					>
						<Trash2 :size="15" aria-hidden="true" />
					</UiButton>
				</template>
				<template #footer>
					<dl class="credentials-card__meta">
						<div>
							<dt>{{ t('username') }}:</dt>
							<dd class="credentials-card__username" :title="item.username">{{ item.username }}</dd>
						</div>
						<div v-if="(item.updatedAt || item.createdAt) > 0">
							<dt>{{ t('updatedAt') }}:</dt>
							<dd class="credentials-card__updated">
								{{ dateFormatter.format(item.updatedAt || item.createdAt) }}
							</dd>
						</div>
					</dl>
				</template>
			</UiCard>
			<UiLoadingTiles v-if="!loaded && loading" class="plugin-catalog__empty" :label="t('loadingCredentials')" />
			<UiEmptyState
				v-else-if="!loaded"
				class="plugin-catalog__empty"
				:icon="KeyRound"
				:title="t('notices.CREDENTIALS_CATALOG_UNAVAILABLE')"
			>
				<UiButton @click="load">{{ t('retry') }}</UiButton>
			</UiEmptyState>
			<UiEmptyState
				class="plugin-catalog__empty"
				v-else-if="!entries.length"
				:icon="items.length ? Search : KeyRound"
				:title="t(items.length ? 'noResults' : 'empty')"
			>
				<UiButton v-if="!items.length" tone="primary" appearance="solid" @click="editor = {}">
					<template #leading><Plus :size="15" /></template>{{ t('add') }}
				</UiButton>
				<UiButton v-else appearance="soft" @click="clearFilters">{{ t('clearFilters') }}</UiButton>
			</UiEmptyState>
		</div>
	</section>
	<CredentialEditor
		:view="view"
		v-if="editor"
		:runtime="runtime"
		:credential="editor.credential"
		@close="editor = undefined"
	/>
	<UiDialog
		:open="!!pending"
		size="sm"
		:close-disabled="deleting"
		:title="t('deleteTitle')"
		:description="t('deleteHint')"
		:close-label="t('close')"
		@update:open="(value) => !value && (pending = undefined)"
	>
		<dl v-if="pending" class="credentials-delete" data-ui-selection="text">
			<dt>{{ t('name') }}</dt>
			<dd>{{ labels.get(pending.id) ?? pending.name }}</dd>
			<dt>{{ t('username') }}</dt>
			<dd>{{ pending.username }}</dd>
			<dt>{{ t('type') }}</dt>
			<dd>{{ t(pending.type + 'Type') }}</dd>
		</dl>
		<template #footer
			><UiButton :disabled="deleting" @click="pending = undefined">{{ t('cancel') }}</UiButton
			><UiButton tone="danger" appearance="solid" :loading="deleting" loading-animation="spinner" @click="remove"
				><template #leading><Trash2 :size="15" /></template>{{ t('delete') }}</UiButton
			></template
		></UiDialog
	>
</template>
