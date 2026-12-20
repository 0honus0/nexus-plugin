<script setup lang="ts">
	import { Check, KeyRound, LockKeyhole, Plus, Search } from '@lucide/vue';
	import { UiButton, UiDialog, UiEmptyState, UiInput, UiLoadingTiles } from 'nexus-terminal/browser/ui';
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { credentialLabels } from './credential-labels.js';
	import CredentialEditor from './CredentialEditor.vue';
	import { messages } from './messages.js';
	import type { CredentialsClient } from './credentials-client-api.js';
	import type { CredentialPickerProps } from './credentials-client-contract.js';
	import type { useCredentialPicker } from './use-credential-picker.js';

	const props = defineProps<
		CredentialPickerProps & { runtime: CredentialsClient; picker: ReturnType<typeof useCredentialPicker> }
	>();
	const { t } = useI18n({ useScope: 'local', messages });
	const creating = ref(false);
	const labels = computed(() => credentialLabels(props.runtime.items.value));
	const { loaded, pending } = props.runtime;
	const { candidates, query, signal: active, finish } = props.picker;

	async function load() {
		if (active.aborted || loaded.value) return;
		try {
			await props.runtime.refresh(active);
		} catch (cause) {
			props.runtime.report(cause, active);
		}
	}

	onMounted(load);
</script>

<template>
	<UiDialog
		v-if="!createOnly"
		:open="true"
		size="md"
		:title="t('pick')"
		:close-label="t('close')"
		:close-disabled="creating"
		@update:open="!$event && finish()"
	>
		<div class="credential-picker">
			<UiInput v-model="query" :placeholder="t('search')" :aria-label="t('search')" type="search">
				<template #leading><Search :size="16" aria-hidden="true" /></template>
			</UiInput>
			<UiLoadingTiles v-if="!loaded && pending" :label="t('loadingCredentials')" />
			<UiEmptyState v-else-if="!loaded" :icon="KeyRound" :title="t('notices.CREDENTIALS_CATALOG_UNAVAILABLE')">
				<UiButton @click="load">{{ t('retry') }}</UiButton>
			</UiEmptyState>
			<UiEmptyState
				v-else-if="!candidates.length"
				:icon="query ? Search : KeyRound"
				:title="t(query ? 'noResults' : 'empty')"
			/>
			<div v-else class="credential-picker__list">
				<button
					v-for="item in candidates"
					:key="item.id"
					type="button"
					:data-ui-tooltip="labels.get(item.id) ?? item.name"
					:aria-pressed="item.id === currentId"
					@click="finish(item)"
				>
					<component :is="item.type === 'password' ? LockKeyhole : KeyRound" :size="16" aria-hidden="true" />
					<span
						><strong>{{ labels.get(item.id) ?? item.name }}</strong
						><span>{{ item.username }} · {{ t(item.type + 'Type') }}</span></span
					>
					<Check v-if="item.id === currentId" :size="16" aria-hidden="true" />
				</button>
			</div>
		</div>
		<template #footer>
			<UiButton @click="finish()">{{ t('cancel') }}</UiButton>
			<UiButton tone="primary" appearance="solid" :disabled="!loaded || !types.length" @click="creating = true"
				><template #leading><Plus :size="16" /></template>{{ t('add') }}</UiButton
			>
		</template>
	</UiDialog>
	<CredentialEditor
		v-if="createOnly || creating"
		:types="types"
		:view="view"
		:runtime="runtime"
		:signal="active"
		@saved="finish"
		@close="createOnly ? finish() : (creating = false)"
	/>
</template>

<style scoped>
	.credential-picker {
		display: grid;
		gap: 12px;
		min-width: 0;
	}
	.credential-picker__list {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 4px;
	}
	.credential-picker__list button {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 12px;
		color: var(--ui-text);
		background: transparent;
		border: 1px solid transparent;
		border-radius: var(--ui-control-radius, 9px);
		text-align: start;
		font: inherit;
		cursor: pointer;
	}
	.credential-picker__list button[aria-pressed='true'] {
		border-color: var(--ui-primary);
		background: var(--ui-primary-soft);
	}
	.credential-picker__list button:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
	}
	.credential-picker__list button:active {
		background: var(--ui-primary-soft);
	}
	@media (hover: hover) {
		.credential-picker__list button:hover {
			background: var(--ui-primary-soft);
		}
	}
	.credential-picker__list button > span {
		flex: 1;
		display: grid;
		gap: 4px;
		overflow-wrap: anywhere;
		font-size: 13px;
	}
	.credential-picker__list strong {
		font-size: 14px;
		font-weight: 600;
	}
	.credential-picker__list svg {
		flex: none;
		color: var(--ui-primary);
	}
</style>
