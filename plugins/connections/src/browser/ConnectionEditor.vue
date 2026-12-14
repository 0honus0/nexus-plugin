<script setup lang="ts">
	import { credentialLabels } from '../../../../shared/browser/credentials/credential-labels.js';
	import { readPrivateKey } from '../../../../shared/browser/credentials/private-key.js';
	import type { Credential, CredentialInput } from '@nexus-terminal/credentials/credentials-client-api';
	import { useI18n } from 'vue-i18n';
	import { computed, onScopeDispose, ref, toRaw, useId, watch } from 'vue';
	import { PluginHttpError, type PluginWindowApi } from 'nexus-terminal/browser';
	import { UiDialog, UiButton, UiInput, UiSelect, UiField } from 'nexus-terminal/browser/ui';
	import { Activity, KeyRound, Save, Upload } from '@lucide/vue';
	import type { ConnectionTestInput } from '../shared/connection-http-types.js';
	import {
		canUseAsSshJumpHost,
		ConnectionInputSchema,
		ConnectionTypeSchema,
		connectionDefaults,
		type Connection,
		type ConnectionType,
	} from '../shared/connection-types';
	import { TestCredentialSchema, type SshRoute } from '../shared/ssh-route-types.js';
	import { inlineCredentialInput } from '../../../../shared/browser/connections/inline-credential.js';
	import { parseQuickAddress } from '../../../../shared/browser/connections/ssh-address.mjs';
	import { connectionEndpoint, suggestedConnectionName } from './connection-presentation.js';
	import { acceptsCredential, useCredentialSelection } from './credential-selection.js';
	import { messages } from './messages.js';
	import { useConnections } from './connections-view.js';
	import TagPicker from './TagPicker.vue';
	import ConnectionRouteFields from './ConnectionRouteFields.vue';
	import ConnectionTest from './ConnectionTest.vue';

	const props = defineProps<{
		connection?: Connection;
		duplicate?: boolean;
		signal: AbortSignal;
		view: PluginWindowApi;
	}>();
	const emit = defineEmits<{ close: []; closeAutoFocus: [event: Event]; saved: [connection: Connection] }>();
	const { t } = useI18n({ useScope: 'local', messages });
	const client = useConnections();
	const { catalog, credentials } = client;
	const defaults = props.connection;
	const draft = ref({
		name: defaults
			? props.duplicate
				? suggestedConnectionName(defaults.name, t('copyName', { name: '' }))
				: defaults.name
			: '',
		type: defaults?.type ?? ('ssh' as ConnectionType),
		host: defaults?.host ?? '',
		username: defaults?.username ?? '',
		domain: defaults?.domain ?? '',
		notes: defaults?.notes ?? '',
		tags: [...(defaults?.tags ?? [])],
	});
	const port = ref(String(defaults?.port ?? 22));
	const route = ref<SshRoute>(structuredClone(toRaw(defaults?.route ?? { kind: 'direct' })));
	const testing = ref<ConnectionTestInput>();
	const saving = ref(false);
	const requiresReview = ref(false);
	const picker = ref<'target' | 'proxy'>();
	const lifetime = new AbortController();
	const signal = AbortSignal.any([props.signal, lifetime.signal]);
	onScopeDispose(() => lifetime.abort());
	const keyFileInput = ref<HTMLInputElement>();
	const {
		catalog: credentialCatalog,
		canInlineCreate,
		addressUsername,
		selectionIssue,
		ambiguous,
		credentialId,
		credentialMode,
		chosenMode,
	} = useCredentialSelection(
		credentials,
		computed(() => draft.value.type),
		defaults?.credentialId,
	);

	const inlineCredential = ref({
		name: '',
		username: defaults?.username ?? '',
		type: 'password' as 'password' | 'privateKey',
		password: '',
		privateKey: '',
		passphrase: '',
	});

	watch(
		() => draft.value.host,
		() => {
			addressUsername.value = undefined;
		},
		{ flush: 'sync' },
	);

	const autoCredentialName = computed(() => {
		const user = inlineCredential.value.username.trim();
		const host = draft.value.host.trim();
		const name = draft.value.name.trim();
		if (user && host) return `${user}@${host}`;
		if (name) return name;
		return user || host || '';
	});

	const credentialNamePlaceholder = computed(() =>
		autoCredentialName.value
			? t('credentialNameAuto', { fallback: autoCredentialName.value })
			: t('credentialNamePlaceholder'),
	);

	const labels = computed(() => credentialLabels(credentials.value?.items.value ?? []));

	function credentialOption({ id, name, username, type }: Credential) {
		return { value: id, label: [labels.value.get(id) ?? name, username, t(type + 'Type')].join(' · ') };
	}

	const credentialOptions = computed(() => [
		{ value: 'none', label: t('noCredential') },
		...(credentialCatalog.value ?? []).map(credentialOption),
	]);
	const proxyCredentials = computed(() => [
		{ value: 'none', label: t('route.noProxyCredential') },
		...(credentials.value?.items.value ?? [])
			.filter(({ type }) => acceptsCredential('proxy', type))
			.map(credentialOption),
	]);
	const pickerTypes = computed<Credential['type'][]>(() =>
		picker.value === 'target' && draft.value.type === 'ssh' ? ['password', 'privateKey'] : ['password'],
	);
	const pickerId = computed(() =>
		picker.value === 'proxy' && route.value.kind === 'proxy'
			? (route.value.credentialId ?? undefined)
			: credentialId.value === 'none'
				? undefined
				: credentialId.value,
	);

	function finishPicker(item?: Credential) {
		const destination = picker.value;
		picker.value = undefined;
		if (!item || signal.aborted || !destination || saving.value) return;
		if (destination === 'target' && acceptsCredential(draft.value.type, item.type)) {
			credentialId.value = item.id;
		} else if (destination === 'proxy' && route.value.kind === 'proxy' && acceptsCredential('proxy', item.type))
			route.value.credentialId = item.id;
	}

	const jumpOptions = computed(() =>
		catalog.value.connections
			.filter((item) => canUseAsSshJumpHost(item) && (props.duplicate || item.id !== defaults?.id))
			.map((item) => ({ value: item.id, label: item.name + ' · ' + connectionEndpoint(item) })),
	);
	watch(
		credentials,
		(api) => {
			picker.value = undefined;
			if (api && !api.loaded.value) void api.refresh(signal).catch((cause) => client.report(cause, signal));
		},
		{ immediate: true },
	);

	function applyQuickAddress(raw: string): boolean {
		const parsed = parseQuickAddress(raw);
		// URI userinfo can contain a password. Never copy it into a public
		// username or the default credential name.
		if (!parsed || parsed.username?.includes(':')) return false;
		if (!inlineCredential.value.username.trim() || inlineCredential.value.username === addressUsername.value)
			inlineCredential.value.username = parsed.username ?? '';
		draft.value.host = parsed.host;
		addressUsername.value = connectionDefaults[draft.value.type].username ? parsed.username : undefined;
		if (parsed.port !== undefined) port.value = String(parsed.port);
		if (!draft.value.name.trim()) draft.value.name = suggestedConnectionName(parsed.host);
		return true;
	}

	function onHostPaste(event: ClipboardEvent): void {
		const text = event.clipboardData?.getData('text');
		if (!text) return;
		if (applyQuickAddress(text)) event.preventDefault();
	}

	function onHostBlur(): void {
		applyQuickAddress(draft.value.host);
	}

	async function uploadPrivateKey(event: Event): Promise<void> {
		const input = event.target as HTMLInputElement;
		try {
			const content = await readPrivateKey(input, signal);
			if (content !== undefined && input === keyFileInput.value && !saving.value && !signal.aborted) {
				inlineCredential.value.privateKey = content;
			}
		} catch (cause) {
			if (input === keyFileInput.value && !signal.aborted) client.report(cause, signal);
		}
	}

	// A global tag deletion changes the persisted row even while its editor
	// is open. Advance only on our confirmed deletion and a fresh snapshot
	// matching the previous server row minus exactly that tag. Never compare
	// to the draft: it may contain other unsaved changes.
	let editBase = props.duplicate ? undefined : defaults;

	function onTagRemoved(name: string) {
		const before = editBase;
		if (!before?.tags.includes(name) || signal.aborted) return;
		const after = catalog.value.connections.find(({ id }) => id === before.id);
		if (!after || after.updatedAt <= before.updatedAt) return;
		const expected = { ...before, tags: before.tags.filter((tag) => tag !== name), updatedAt: after.updatedAt };
		if (JSON.stringify(after) === JSON.stringify(expected)) editBase = after;
	}

	const tagOverlay = ref(false);
	const formId = useId();
	const types = computed(() => ConnectionTypeSchema.options.map((value) => ({ value, label: t('types.' + value) })));
	watch(
		() => draft.value.type,
		(type, previous) => {
			if (Number(port.value) === connectionDefaults[previous].port)
				port.value = String(connectionDefaults[type].port);
			if (!connectionDefaults[type].username) {
				draft.value.username = '';
				addressUsername.value = undefined;
			}
			if (!connectionDefaults[type].domain) draft.value.domain = '';
			if (!acceptsCredential(type, inlineCredential.value.type)) {
				inlineCredential.value.type = 'password';
				inlineCredential.value.privateKey = '';
				inlineCredential.value.passphrase = '';
			}
		},
	);

	function prepare() {
		applyQuickAddress(draft.value.host);
		if (selectionIssue.value) {
			client.report(new Error(selectionIssue.value), signal);
			return;
		}
		if (ambiguous.value) {
			picker.value = 'target';
			return;
		}
		const resolvedName = draft.value.name.trim() || suggestedConnectionName(draft.value.host.trim());
		const useInlineCredential = credentialMode.value === 'create' && canInlineCreate.value;
		const linkedId =
			useInlineCredential || !credentialId.value || credentialId.value === 'none' ? null : credentialId.value;
		const baseCheck = ConnectionInputSchema.safeParse({
			...draft.value,
			route: draft.value.type === 'ssh' ? route.value : { kind: 'direct' },
			name: resolvedName,
			port: Number(port.value),
			credentialId: linkedId,
			username: useInlineCredential || linkedId ? '' : (addressUsername.value ?? draft.value.username),
		});
		if (!baseCheck.success) {
			const hostIssue = baseCheck.error.issues.find(({ path }) => path.at(-1) === 'host');
			const code = hostIssue
				? hostIssue.path[0] === 'route'
					? 'CONNECTIONS_PROXY_HOST_INVALID'
					: 'CONNECTIONS_HOST_INVALID'
				: 'CONNECTIONS_INVALID_REQUEST';
			client.report(new Error(code), signal);
			return;
		}

		const { route: preparedRoute, type } = baseCheck.data;
		if (linkedId && !credentialCatalog.value?.some(({ id }) => id === linkedId)) {
			client.report(
				new Error(credentialCatalog.value ? 'CREDENTIALS_NOT_FOUND' : 'CREDENTIALS_CATALOG_UNAVAILABLE'),
				signal,
			);
			return;
		}
		if (
			preparedRoute?.kind === 'proxy' &&
			preparedRoute.credentialId &&
			!credentials.value?.items.value.some(
				({ id, type }) => id === preparedRoute.credentialId && acceptsCredential('proxy', type),
			)
		) {
			client.report(new Error('CONNECTIONS_PROXY_CREDENTIAL_INVALID'), signal);
			return;
		}
		let credInput: CredentialInput | undefined;
		if (useInlineCredential) {
			const cred = inlineCredential.value;
			if (!acceptsCredential(type, cred.type)) {
				client.report(new Error('CREDENTIALS_KEY_TYPE_UNSUPPORTED'), signal);
				return;
			}
			credInput = inlineCredentialInput(cred.type, cred, autoCredentialName.value || resolvedName);
			if (!credInput) {
				client.report(new Error('CREDENTIALS_INVALID_REQUEST'), signal);
				return;
			}
		}
		return { connection: baseCheck.data, credInput };
	}

	function testConnection() {
		if (testing.value || saving.value || signal.aborted) return;
		const prepared = prepare();
		if (!prepared) return;
		const { connection, credInput } = prepared;
		const credential = credInput && TestCredentialSchema.safeParse(credInput);
		if (credential && !credential.success) {
			client.report(new Error('CREDENTIALS_INVALID_REQUEST'), signal);
			return;
		}
		testing.value = {
			connection,
			connectionId: props.duplicate ? undefined : defaults?.id,
			credential: credential?.data,
		};
	}

	async function save() {
		if (saving.value || signal.aborted) return;
		if (requiresReview.value) return;
		const prepared = prepare();
		if (!prepared) return;
		const { connection, credInput } = prepared;
		const editId = props.duplicate ? undefined : defaults?.id;
		let submitting = false;
		saving.value = true;
		try {
			if (credInput) {
				// Avoid sending an inline secret for an already-invalid route.
				// The backend rechecks everything in the serialized save.
				if (editId || connection.route?.kind === 'jump') {
					await client.refresh(signal);
					if (signal.aborted) return;
					const entries = catalog.value.connections;
					if (editId && !entries.some(({ id }) => id === editId)) throw new Error('CONNECTIONS_NOT_FOUND');
					if (
						editId &&
						!canUseAsSshJumpHost(connection) &&
						entries.some(({ route }) => route?.kind === 'jump' && route.connectionIds.includes(editId))
					)
						throw new Error('CONNECTIONS_JUMP_IN_USE');
					if (
						connection.route?.kind === 'jump' &&
						connection.route.connectionIds.some(
							(id) =>
								id === editId ||
								!entries.some((entry) => entry.id === id && canUseAsSshJumpHost(entry)),
						)
					)
						throw new Error('CONNECTIONS_JUMP_INVALID');
				}
				if (!credentials.value) throw new Error('CREDENTIALS_CATALOG_UNAVAILABLE');
			}
			submitting = true;
			const saved = await client.save(connection, editId, props.view, signal, {
				inlineCredential: credInput,
				expectedUpdatedAt: editBase?.updatedAt,
			});
			if (signal.aborted) return;
			emit('saved', saved);
		} catch (cause) {
			if (signal.aborted) return;
			if (submitting && credInput && !(cause instanceof PluginHttpError && cause.status < 500)) {
				// No blind retry or guessed association after a lost receipt.
				// Only the backend can finish a pending save.
				requiresReview.value = true;
				inlineCredential.value.password = '';
				inlineCredential.value.privateKey = '';
				inlineCredential.value.passphrase = '';
				client.report(
					cause instanceof PluginHttpError && cause.code === 'CONNECTIONS_SAVE_PENDING'
						? cause
						: new Error('CONNECTIONS_INLINE_CREDENTIAL_UNCERTAIN'),
					signal,
				);
				await Promise.allSettled([client.refresh(signal), credentials.value?.refresh(signal)]);
				return;
			}
			client.report(cause, signal);
		} finally {
			saving.value = false;
		}
	}
</script>
<template>
	<UiDialog
		:open="true"
		:title="t(defaults && !duplicate ? 'edit' : 'add')"
		:close-label="t('close')"
		size="md"
		:close-disabled="saving"
		:close-on-escape="!tagOverlay && !picker"
		:close-on-interact-outside="false"
		@close-auto-focus="emit('closeAutoFocus', $event)"
		@update:open="(value) => !value && !saving && !picker && emit('close')"
	>
		<form :id="formId" class="connections-form" @submit.prevent="save">
			<div class="connections-form-address">
				<UiField :label="t('host')" v-slot="field"
					><UiInput
						v-model="draft.host"
						:id="field.id"
						:placeholder="t('hostPlaceholder')"
						required
						autofocus
						maxlength="253"
						autocomplete="off"
						spellcheck="false"
						:disabled="saving"
						@paste="onHostPaste"
						@blur="onHostBlur"
				/></UiField>
				<span class="connections-address-separator" aria-hidden="true">:</span>
				<UiField :label="t('port')" v-slot="field"
					><UiInput
						:model-value="String(port)"
						@update:model-value="port = String($event)"
						:id="field.id"
						type="number"
						inputmode="numeric"
						required
						min="1"
						max="65535"
						step="1"
						:disabled="saving"
				/></UiField>
			</div>
			<div class="connections-form-row">
				<UiField :label="t('name')" v-slot="field"
					><UiInput
						v-model="draft.name"
						:id="field.id"
						:placeholder="t('namePlaceholder')"
						maxlength="120"
						:disabled="saving"
				/></UiField>
				<UiField :label="t('type')" v-slot="field"
					><UiSelect v-model="draft.type" :id="field.id" :options="types" block :disabled="saving"
				/></UiField>
			</div>
			<div class="connections-credential-section">
				<div class="connections-credential-header">
					<span class="connections-credential-label">{{ t('credential') }}</span>
					<div
						v-if="canInlineCreate"
						class="connections-segmented connections-segmented--full"
						role="group"
						:aria-label="t('credential')"
					>
						<button
							type="button"
							class="connections-segmented__item"
							:aria-pressed="credentialMode === 'select'"
							:disabled="saving"
							@click="chosenMode = 'select'"
						>
							{{ t('selectExistingCredential') }}
						</button>
						<button
							type="button"
							class="connections-segmented__item"
							:aria-pressed="credentialMode === 'create'"
							:disabled="saving"
							@click="chosenMode = 'create'"
						>
							{{ t('createNewCredential') }}
						</button>
					</div>
				</div>
				<div v-if="credentialMode === 'select' || !canInlineCreate" class="connections-credential">
					<UiSelect
						v-model="credentialId"
						:placeholder="t(ambiguous ? 'chooseCredential' : 'noCredential')"
						:invalid="ambiguous"
						:options="credentialOptions"
						:aria-label="t('credential')"
						block
						:disabled="saving"
					/>
					<UiButton
						icon-only
						appearance="soft"
						:disabled="saving || !credentials"
						:aria-label="t('pickCredential')"
						@click="picker = 'target'"
					>
						<KeyRound :size="16" aria-hidden="true" />
					</UiButton>
				</div>
				<div v-else class="connections-inline-cred" @input="chosenMode = 'create'">
					<div class="connections-inline-cred__row">
						<UiField :label="t('credentialUsername')" v-slot="field">
							<UiInput
								v-model="inlineCredential.username"
								:id="field.id"
								required
								maxlength="120"
								autocomplete="off"
								:disabled="saving"
							/>
						</UiField>
						<UiField v-if="draft.type === 'ssh'" :label="t('credentialType')" v-slot="field">
							<div
								:id="field.id"
								class="connections-segmented connections-segmented--full"
								role="group"
								:aria-label="t('credentialType')"
							>
								<button
									type="button"
									class="connections-segmented__item"
									:aria-pressed="inlineCredential.type === 'password'"
									:disabled="saving"
									@click="inlineCredential.type = 'password'"
								>
									{{ t('passwordType') }}
								</button>
								<button
									type="button"
									class="connections-segmented__item"
									:aria-pressed="inlineCredential.type === 'privateKey'"
									:disabled="saving"
									@click="inlineCredential.type = 'privateKey'"
								>
									{{ t('privateKeyType') }}
								</button>
							</div>
						</UiField>
					</div>
					<UiField
						v-if="inlineCredential.type === 'password'"
						:label="t('credentialPassword')"
						v-slot="field"
					>
						<UiInput
							v-model="inlineCredential.password"
							:id="field.id"
							type="password"
							required
							autocomplete="new-password"
							:disabled="saving"
						/>
					</UiField>
					<template v-else>
						<UiField :label="t('credentialPrivateKey')" v-slot="field">
							<textarea
								v-model="inlineCredential.privateKey"
								:id="field.id"
								class="connections-key"
								required
								rows="4"
								spellcheck="false"
								autocomplete="off"
								:disabled="saving"
							/>
						</UiField>
						<input
							ref="keyFileInput"
							type="file"
							hidden
							:aria-label="t('uploadPrivateKey')"
							@change="uploadPrivateKey"
						/>
						<UiButton block appearance="soft" :disabled="saving" @click="keyFileInput?.click()">
							<template #leading><Upload :size="15" /></template>{{ t('uploadPrivateKey') }}
						</UiButton>
						<UiField :label="t('credentialPassphrase')" v-slot="field">
							<UiInput
								v-model="inlineCredential.passphrase"
								:id="field.id"
								type="password"
								autocomplete="new-password"
								:disabled="saving"
							/>
						</UiField>
					</template>
					<UiField :label="t('credentialNameOptional')" v-slot="field">
						<UiInput
							v-model="inlineCredential.name"
							:id="field.id"
							:placeholder="credentialNamePlaceholder"
							maxlength="120"
							:disabled="saving"
						/>
					</UiField>
				</div>
			</div>
			<section v-if="draft.type === 'ssh'" class="connections-ssh-route" :aria-label="t('route.title')">
				<div class="connections-ssh-route__heading">
					<h3>{{ t('route.title') }}</h3>
					<UiButton
						appearance="ghost"
						density="compact"
						:disabled="saving"
						:loading="!!testing"
						loading-focusable
						@click="testConnection"
					>
						<template #leading><Activity :size="15" /></template>{{ t('test.actionShort') }}
					</UiButton>
				</div>
				<ConnectionRouteFields
					v-model="route"
					:jump-options="jumpOptions"
					:proxy-credentials="proxyCredentials"
					:can-pick="!!credentials"
					@pick="picker = 'proxy'"
					:disabled="saving"
				/>
			</section>
			<UiField v-if="connectionDefaults[draft.type].domain" :label="t('domain')" v-slot="field"
				><UiInput v-model="draft.domain" :id="field.id" maxlength="120" :disabled="saving"
			/></UiField>
			<UiField :label="t('tags')" v-slot="field"
				><TagPicker
					v-model="draft.tags"
					:input-id="field.id"
					:input-described-by="field.describedby"
					:tags="catalog.tags"
					:signal="signal"
					:view="view"
					:disabled="saving"
					@removed="onTagRemoved"
					@overlay-change="tagOverlay = $event"
			/></UiField>
			<UiField :label="t('notes')" v-slot="field">
				<textarea
					:disabled="saving"
					v-model="draft.notes"
					:id="field.id"
					class="connections-notes"
					rows="2"
					maxlength="2000"
				/>
			</UiField>
		</form>
		<template #footer
			><UiButton appearance="soft" :disabled="saving" @click="emit('close')">{{ t('cancel') }}</UiButton
			><UiButton
				:form="formId"
				type="submit"
				tone="primary"
				appearance="solid"
				:loading="saving"
				:disabled="requiresReview"
				loading-animation="spinner"
				><template #leading><Save :size="15" /></template>{{ t('save') }}</UiButton
			></template
		>
	</UiDialog>
	<component
		v-if="picker && credentials"
		:is="credentials.picker"
		:view="view"
		:signal="signal"
		:types="pickerTypes"
		:current-id="pickerId"
		@finish="finishPicker"
	/>
	<ConnectionTest v-if="testing" :request="testing" :view="view" @close="testing = undefined" />
</template>
