<script setup lang="ts">
	import { Fingerprint, Pencil, Plus, RefreshCw, Trash2 } from '@lucide/vue';
	import { PluginHttpError, type PluginWindowProps } from 'nexus-terminal/browser';
	import {
		UiButton,
		UiDialog,
		UiEmptyState,
		UiField,
		UiInput,
		UiList,
		UiListItem,
		UiLoadingTiles,
		UiScrollArea,
	} from 'nexus-terminal/browser/ui';
	import { computed, onMounted, ref, useId } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { PasskeyListSchema, PasskeyNameSchema, PasskeySchema, type Passkey } from '../shared/passkey-http-types.js';
	import { messages } from './messages.js';
	import {
		PasskeyRegistrationUnconfirmed,
		passkeyRequestSignal,
		passkeysSupported,
		registerPasskey,
		reportPasskeyFailure,
	} from './passkey-client-api.js';
	import { z } from 'zod';

	const { context, view } = defineProps<PluginWindowProps>();
	const { t, n, locale } = useI18n({ useScope: 'local', messages });
	const cardTitleId = useId();
	const items = ref<Passkey[]>();
	const reading = ref(false);
	const adding = ref(false);
	const removing = ref(false);
	const selected = ref<Passkey>();
	const renaming = ref(false);
	const renameTarget = ref<Passkey>();
	const renameName = ref('');
	const renameFormId = useId();
	const pending = computed(() => adding.value || removing.value || renaming.value);
	const parsedName = computed(() => PasskeyNameSchema.safeParse(renameName.value).data);
	const supported = passkeysSupported();
	const dateFormatter = computed(
		() => new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: '2-digit', day: '2-digit' }),
	);

	function formatDate(timestamp: number): string {
		return timestamp > 0 ? dateFormatter.value.format(new Date(timestamp)) : '';
	}

	function formatMeta(item: Passkey): string {
		const date = formatDate(item.createdAt);
		return date ? `${item.origin} · ${date}` : item.origin;
	}

	function formatRenameHint(item: Passkey): string {
		const date = formatDate(item.createdAt);
		return date ? t('renameMetaDated', { origin: item.origin, date }) : t('renameMeta', { origin: item.origin });
	}

	async function load(mode: 'normal' | 'reconcile' = 'normal') {
		if (reading.value || view.signal.aborted) return;
		reading.value = true;
		const signal = passkeyRequestSignal(view.signal);
		try {
			const result = await context.app.http.json('/passkeys', PasskeyListSchema, { signal });
			signal.throwIfAborted();
			items.value = result.items;
		} catch (cause) {
			if (mode === 'normal') reportPasskeyFailure(context, cause, view.signal);
		} finally {
			reading.value = false;
		}
	}

	onMounted(load);

	async function add() {
		if (!items.value || pending.value) return;
		adding.value = true;
		try {
			const item = await context.app.tasks.run((signal) => registerPasskey(context, signal), {
				view,
			});
			view.signal.throwIfAborted();
			items.value = [...items.value, item];
			context.app.log.report({ level: 'info', code: 'PASSKEY_ADDED', userVisible: true });
		} catch (cause) {
			reportPasskeyFailure(context, cause, view.signal);
			if (cause instanceof PasskeyRegistrationUnconfirmed) await load('reconcile');
		} finally {
			adding.value = false;
		}
	}

	function openRename(item: Passkey): void {
		renameName.value = item.name;
		renameTarget.value = item;
	}

	function reportChangeFailure(item: Passkey, cause: unknown): void {
		if (view.signal.aborted) return;
		if (cause instanceof PluginHttpError && cause.code === 'PASSKEY_NOT_FOUND') {
			items.value = items.value?.filter(({ id }) => id !== item.id);
			renameTarget.value = undefined;
			selected.value = undefined;
		}
		reportPasskeyFailure(context, cause, view.signal);
	}

	async function rename(): Promise<void> {
		const item = renameTarget.value;
		const name = parsedName.value;
		if (!item || !name || name === item.name || pending.value) return;
		renaming.value = true;
		try {
			const updated = await context.app.tasks.run(
				(signal) =>
					context.app.http.json('/passkeys/' + encodeURIComponent(item.id), PasskeySchema, {
						signal: passkeyRequestSignal(signal),
						method: 'PATCH',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ name }),
					}),
				{ view },
			);
			view.signal.throwIfAborted();
			items.value = items.value?.map((entry) => (entry.id === updated.id ? updated : entry));
			renameTarget.value = undefined;
			context.app.log.report({ level: 'info', code: 'PASSKEY_RENAMED', userVisible: true });
		} catch (cause) {
			reportChangeFailure(item, cause);
		} finally {
			renaming.value = false;
		}
	}

	async function remove() {
		const item = selected.value;
		if (!item || !items.value || pending.value) return;
		removing.value = true;
		try {
			await context.app.tasks.run(
				(signal) =>
					context.app.http.json('/passkeys/' + encodeURIComponent(item.id), z.undefined(), {
						signal: passkeyRequestSignal(signal),
						method: 'DELETE',
					}),
				{ view },
			);
			view.signal.throwIfAborted();
			items.value = items.value.filter(({ id }) => id !== item.id);
			selected.value = undefined;
			context.app.log.report({ level: 'info', code: 'PASSKEY_REMOVED', userVisible: true });
		} catch (cause) {
			reportChangeFailure(item, cause);
		} finally {
			removing.value = false;
		}
	}
</script>

<template>
	<UiScrollArea class="passkey-app" :aria-label="t('title')" :aria-busy="reading">
		<UiLoadingTiles v-if="reading && !items" class="passkey-empty" :label="t('loading')" />
		<UiEmptyState v-else-if="!items" class="passkey-empty" :icon="Fingerprint" :title="t('loadFailed')">
			<UiButton @click="load()"><RefreshCw :size="16" />{{ t('retry') }}</UiButton>
		</UiEmptyState>
		<UiEmptyState
			v-else-if="items.length === 0"
			class="passkey-empty"
			:icon="Fingerprint"
			:title="t('empty')"
			:description="supported ? t('emptyDescription') : t('secureOrigin')"
			:raised="supported"
		>
			<template v-if="supported" #default>
				<UiButton
					tone="primary"
					:loading="adding"
					:disabled="removing || renaming"
					loading-animation="spinner"
					@click="add"
				>
					<template #leading><Plus :size="16" aria-hidden="true" /></template>
					{{ t('add') }}
				</UiButton>
			</template>
		</UiEmptyState>
		<p v-if="!supported && !!items?.length" class="passkey-hint">{{ t('secureOrigin') }}</p>
		<section v-if="items?.length" class="passkey-card" :aria-labelledby="cardTitleId">
			<header class="passkey-header">
				<div class="passkey-identity">
					<h2 :id="cardTitleId">{{ t('registered') }}</h2>
					<span class="passkey-count">{{ n(items.length) }}</span>
				</div>
				<UiButton
					v-if="supported"
					appearance="soft"
					density="compact"
					tone="primary"
					:aria-label="t('add')"
					:title="t('add')"
					:loading="adding"
					:disabled="removing || renaming"
					loading-animation="spinner"
					@click="add"
				>
					<template #leading><Plus :size="15" aria-hidden="true" /></template>
					{{ t('addShort') }}
				</UiButton>
			</header>
			<UiList class="passkey-list">
				<UiListItem
					v-for="item in items"
					:key="item.id"
					:title="item.name || t('defaultName')"
					:description="formatMeta(item)"
				>
					<template #icon>
						<span class="passkey-badge" aria-hidden="true"><Fingerprint :size="18" /></span>
					</template>
					<template #description>
						<span class="passkey-meta">
							<span class="passkey-origin">{{ item.origin }}</span>
							<template v-if="formatDate(item.createdAt)">
								<span class="passkey-dot" aria-hidden="true">·</span>
								<span class="passkey-date">{{ formatDate(item.createdAt) }}</span>
							</template>
						</span>
					</template>
					<template #actions>
						<UiButton
							icon-only
							appearance="ghost"
							:aria-label="t('renameNamed', { name: item.name || t('defaultName') })"
							:title="t('renameTitle')"
							:disabled="pending"
							@click="openRename(item)"
						>
							<Pencil :size="16" aria-hidden="true" />
						</UiButton>
						<UiButton
							icon-only
							appearance="ghost"
							tone="danger"
							:aria-label="t('remove') + ' · ' + (item.name || t('defaultName'))"
							:disabled="pending"
							@click="selected = item"
						>
							<Trash2 :size="16" />
						</UiButton>
					</template>
				</UiListItem>
			</UiList>
		</section>
		<UiDialog
			:open="!!renameTarget"
			size="sm"
			:close-disabled="renaming"
			:title="t('renameTitle')"
			:close-label="t('close')"
			@update:open="!$event && (renameTarget = undefined)"
		>
			<form :id="renameFormId" @submit.prevent="rename">
				<UiField
					:label="t('name')"
					:hint="renameTarget ? formatRenameHint(renameTarget) : undefined"
					v-slot="field"
				>
					<UiInput
						:id="field.id"
						v-model="renameName"
						:placeholder="t('defaultName')"
						:disabled="renaming"
						:aria-describedby="field.describedby"
						maxlength="80"
						autofocus
					/>
				</UiField>
			</form>
			<template #footer>
				<UiButton :disabled="renaming" @click="renameTarget = undefined">{{ t('cancel') }}</UiButton>
				<UiButton
					:form="renameFormId"
					type="submit"
					tone="primary"
					:loading="renaming"
					:disabled="!parsedName || parsedName === renameTarget?.name"
				>
					{{ t('save') }}
				</UiButton>
			</template>
		</UiDialog>
		<UiDialog
			:open="!!selected"
			size="sm"
			:close-disabled="removing"
			:title="t('removeTitle')"
			:description="t('removeDescription')"
			:close-label="t('close')"
			@update:open="!$event && (selected = undefined)"
		>
			<div v-if="selected" class="passkey-remove-target">
				<span class="passkey-badge passkey-badge--sm" aria-hidden="true"><Fingerprint :size="16" /></span>
				<div class="passkey-remove-info">
					<strong class="passkey-remove-name">{{ selected.name || t('defaultName') }}</strong>
					<span class="passkey-remove-meta">{{ formatMeta(selected) }}</span>
				</div>
			</div>
			<template #footer>
				<UiButton :disabled="removing" @click="selected = undefined">{{ t('cancel') }}</UiButton>
				<UiButton tone="danger" :loading="removing" @click="remove">{{ t('remove') }}</UiButton>
			</template>
		</UiDialog>
	</UiScrollArea>
</template>

<style scoped>
	.passkey-app {
		block-size: 100%;
		box-sizing: border-box;
		gap: 14px;
		padding: clamp(16px, 4vw, 22px);
	}
	.passkey-empty {
		flex: 1 0 auto;
	}
	.passkey-card {
		flex: none;
		min-inline-size: 0;
		overflow: hidden;
		border: 1px solid color-mix(in srgb, var(--ui-border) 82%, transparent);
		border-radius: 16px;
		background: var(--ui-surface);
		box-shadow: 0 2px 10px color-mix(in srgb, #241b35 5%, transparent);
	}
	.passkey-header {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 10px 12px;
		padding: 12px 16px;
		border-block-end: 1px solid color-mix(in srgb, var(--ui-border) 74%, transparent);
		background: color-mix(in srgb, var(--ui-muted) 3%, var(--ui-surface));
	}
	.passkey-identity {
		display: flex;
		align-items: center;
		gap: 8px;
		min-inline-size: 0;
	}
	.passkey-identity h2 {
		margin: 0;
		font-size: 14.5px;
		font-weight: 600;
		line-height: 1.3;
	}
	.passkey-count {
		flex: none;
		padding: 1px 7px;
		border-radius: 6px;
		background: color-mix(in srgb, var(--ui-muted) 11%, transparent);
		color: var(--ui-muted);
		font-size: 12px;
		font-variant-numeric: tabular-nums;
	}
	.passkey-list {
		--ui-list-border: color-mix(in srgb, var(--ui-border) 68%, transparent);
		--ui-list-radius: 0;
		--ui-list-item-padding: 13px 16px;
		border: 0;
		border-radius: 0;
	}
	.passkey-list :deep([data-ui-part='list-item-icon']) {
		width: auto;
	}
	.passkey-badge {
		display: grid;
		place-items: center;
		flex: none;
		inline-size: 36px;
		block-size: 36px;
		border-radius: 11px;
		background: color-mix(in srgb, var(--ui-primary) 12%, var(--ui-surface));
		color: var(--ui-primary);
	}
	.passkey-badge--sm {
		inline-size: 32px;
		block-size: 32px;
		border-radius: 9px;
	}
	.passkey-meta {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		max-inline-size: 100%;
		min-inline-size: 0;
	}
	.passkey-origin {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		min-inline-size: 0;
	}
	.passkey-dot {
		flex: none;
		opacity: 0.55;
	}
	.passkey-date {
		flex: none;
		font-variant-numeric: tabular-nums;
	}
	.passkey-hint {
		margin: 0;
		color: var(--ui-muted);
		font-size: 12.5px;
	}
	.passkey-remove-target {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 11px 12px;
		border: 1px solid color-mix(in srgb, var(--ui-border) 74%, transparent);
		border-radius: 10px;
		background: color-mix(in srgb, var(--ui-muted) 6%, var(--ui-surface));
		min-inline-size: 0;
	}
	.passkey-remove-info {
		display: grid;
		gap: 2px;
		min-inline-size: 0;
	}
	.passkey-remove-name {
		font-size: 13.5px;
		font-weight: 600;
		color: var(--ui-text);
		overflow-wrap: anywhere;
	}
	.passkey-remove-meta {
		font-size: 12px;
		color: var(--ui-muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
