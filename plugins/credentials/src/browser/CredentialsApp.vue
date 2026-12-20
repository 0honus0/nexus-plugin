<script setup lang="ts">
	import type { CatalogUiApi } from '@nexus-terminal/ui/ui-api';
	import { ref, computed, onMounted, useId } from 'vue';
	import { KeyRound, LockKeyhole, Pencil, Plus, Search, Trash2 } from '@lucide/vue';
	import { UiInput, UiButton, UiEmptyState, UiDialog, UiLoadingTiles } from 'nexus-terminal/browser/ui';
	import type { PluginWindowProps } from 'nexus-terminal/browser';

	import { useI18n } from 'vue-i18n';
	import { messages } from './messages.js';
	import type { CredentialsClient } from './credentials-client-api.js';
	import type { Credential } from '../shared/credentials-types';
	import { credentialLabels } from './credential-labels.js';
	import CredentialEditor from './CredentialEditor.vue';
	const props = defineProps<PluginWindowProps & { runtime: CredentialsClient; ui: CatalogUiApi }>();
	const { t, locale } = useI18n({ useScope: 'local', messages });
	const { items, loaded, pending: requests } = props.runtime;
	const labels = computed(() => credentialLabels(items.value));
	const deleteDetailsId = useId();
	const deleteHintId = useId();
	const UiCard = props.ui.getUiCard();
	const { retry, rememberOpener, onDialogCloseFocus } = props.ui.useCatalogFocus(props.view.signal);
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
	const searchable = computed(() => {
		const names = new Map<string, number>();
		for (const { name } of items.value) names.set(name, (names.get(name) ?? 0) + 1);
		return items.value.map((item) => {
			const label = labels.value.get(item.id) ?? item.name;
			return {
				item,
				label,
				actionName:
					names.get(item.name) === 1 ? label : label + ' · ' + item.username + ' · ' + t(item.type + 'Type'),
				terms: [item.name.toLowerCase(), item.username.toLowerCase()],
			};
		});
	});
	const entries = computed(() => {
		const query = search.value.trim().toLowerCase();
		return searchable.value.filter(
			({ item, terms }) =>
				(type.value === 'all' || item.type === type.value) &&
				(!query || terms.some((term) => term.includes(query))),
		);
	});

	const catalogScroll = ref<HTMLElement>();
	const UiVirtualGrid = props.ui.getUiVirtualGrid();

	function clearFilters() {
		search.value = '';
		type.value = 'all';
		searchInput.value?.focus();
	}

	async function load() {
		if (loaded.value) return;
		const { signal } = props.view;
		return props.runtime.reload(signal);
	}

	onMounted(() => void load());

	function edit(credential?: Credential) {
		rememberOpener();
		editor.value = { credential };
	}

	function confirmDelete(item: Credential) {
		rememberOpener();
		pending.value = item;
	}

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
	<section ref="catalogRoot" class="credentials-app plugin-catalog" data-ui-selection="none">
		<header v-if="!loaded || items.length" class="plugin-catalog__header">
			<div class="plugin-catalog__search">
				<UiInput
					ref="searchInput"
					data-catalog-focus="search"
					type="search"
					v-model="search"
					:placeholder="t('searchShort')"
					:aria-label="t('search')"
				>
					<template #leading><Search :size="16" aria-hidden="true" /></template>
				</UiInput>
			</div>
			<div class="credentials-options" role="group" :aria-label="t('type')">
				<UiButton
					v-for="option in typeOptions"
					:key="option.value"
					appearance="segment"
					density="compact"
					:title="option.label"
					:aria-pressed="type === option.value"
					@click="type = option.value"
				>
					{{ option.label }}
				</UiButton>
			</div>
			<UiButton
				appearance="tinted"
				tone="primary"
				icon-only
				:aria-label="t('add')"
				:title="t('add')"
				@click="edit()"
			>
				<Plus :size="18" aria-hidden="true" />
			</UiButton>
		</header>
		<div
			ref="catalogScroll"
			class="credentials-list plugin-catalog__list"
			:data-empty="(loaded && !entries.length) || undefined"
			:data-loading="(!loaded && loading) || undefined"
			:aria-busy="loading"
		>
			<UiVirtualGrid
				v-if="entries.length"
				:scroll-element="catalogScroll"
				:items="entries"
				:item-key="(entry) => entry.item.id"
				:min-width="285"
				:query="search"
				:reset-key="type"
			>
				<template #item="{ item: { item, label, actionName } }">
					<UiCard
						class="credentials-card plugin-catalog__card"
						:data-type="item.type"
						:title="label"
						:action-label="
							t('edit') + ' · ' + label + ' · ' + item.username + ' · ' + t(item.type + 'Type')
						"
						:icon="item.type === 'password' ? LockKeyhole : KeyRound"
						tone="primary"
						@select="edit(item)"
					>
						<template #title-end>
							<span class="credentials-card__badge">{{ t('tile.' + item.type) }}</span>
						</template>
						<template #description>
							<span class="credentials-card__subtitle">
								<span class="credentials-card__username" :title="item.username">{{
									item.username
								}}</span>
								<span v-if="(item.updatedAt || item.createdAt) > 0" class="credentials-card__updated">
									· {{ dateFormatter.format(item.updatedAt || item.createdAt) }}
								</span>
							</span>
						</template>
						<template #actions>
							<UiButton
								appearance="subtle"
								density="compact"
								icon-only
								:title="t('editShort')"
								:aria-label="t('editShort') + ' · ' + actionName"
								@click="edit(item)"
							>
								<Pencil :size="15" aria-hidden="true" />
							</UiButton>
							<UiButton
								appearance="subtle"
								density="compact"
								tone="danger"
								icon-only
								:title="t('delete')"
								:aria-label="t('delete') + ' · ' + actionName"
								@click="confirmDelete(item)"
							>
								<Trash2 :size="15" aria-hidden="true" />
							</UiButton>
						</template>
					</UiCard>
				</template>
			</UiVirtualGrid>
			<UiLoadingTiles v-if="!loaded && loading" class="plugin-catalog__empty" :label="t('loadingCredentials')" />
			<UiEmptyState
				v-else-if="!loaded"
				class="plugin-catalog__empty"
				:icon="KeyRound"
				:title="t('notices.CREDENTIALS_CATALOG_UNAVAILABLE')"
			>
				<UiButton data-catalog-focus="retry" @click="(event: MouseEvent) => retry(event, load)">{{
					t('retry')
				}}</UiButton>
			</UiEmptyState>
			<UiEmptyState
				class="plugin-catalog__empty"
				v-else-if="!entries.length"
				:icon="items.length ? Search : KeyRound"
				:title="t(items.length ? 'noResults' : 'empty')"
				:description="items.length ? undefined : t('emptyHint')"
				:raised="!items.length"
			>
				<UiButton v-if="!items.length" tone="primary" data-catalog-focus="add" @click="edit()">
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
		@close-auto-focus="onDialogCloseFocus"
	/>
	<UiDialog
		:open="!!pending"
		@close-auto-focus="onDialogCloseFocus"
		size="sm"
		:close-disabled="deleting"
		:title="t('deleteTitle')"
		:description="t('deleteHint')"
		:aria-describedby="pending ? deleteHintId + ' ' + deleteDetailsId : undefined"
		:close-label="t('close')"
		@update:open="(value) => !value && (pending = undefined)"
	>
		<span v-if="pending" :id="deleteHintId" hidden>{{ t('deleteHint') }}</span>
		<dl v-if="pending" :id="deleteDetailsId" class="credentials-delete" data-ui-selection="text">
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
