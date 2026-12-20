<script setup lang="ts">
	import type { Credential, CredentialInput } from '@nexus-terminal/credentials/credentials-client-api';
	import { useI18n } from 'vue-i18n';
	import { computed, onScopeDispose, ref, toRaw, useId, watch } from 'vue';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import { UiDialog, UiButton, UiInput, UiSelect, UiField } from 'nexus-terminal/browser/ui';
	import { Save, Upload } from '@lucide/vue';
	import {
		canUseAsSshJumpHost,
		ConnectionInputSchema,
		ConnectionTypeSchema,
		connectionDefaults,
		type Connection,
		type ConnectionType,
	} from '../shared/connection-types';
	import type { SshRoute } from '../shared/ssh-route-types.js';
	import { suggestedConnectionName } from './connection-presentation.js';
	import { acceptsCredential, useCredentialSelection } from './credential-selection.js';
	import { messages } from './messages.js';
	import { useConnections } from './connections-view.js';
	import TagPicker from './TagPicker.vue';
	import ConnectionRouteFields from './ConnectionRouteFields.vue';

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
	const saving = ref(false);
	const requiresReview = ref(false);
	type Destination = 'target' | 'proxy';
	const creatingFor = ref<Destination>();
	const credentialOpen = ref(false);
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

	const labels = computed(() => credentials.value?.credentialLabels(credentials.value.items.value));

	function credentialOption({ id, name, username, type }: Credential) {
		return { value: id, label: [labels.value?.get(id) ?? name, username, t(type + 'Type')].join(' · ') };
	}

	const newCredential = computed(() => ({ value: 'create', label: t('createNewCredential') }));
	const credentialOptions = computed(() => [
		{ value: 'none', label: t('noCredential') },
		...(draft.value.type === 'vnc' ? [newCredential.value] : []),
		...(credentialCatalog.value ?? []).map(credentialOption),
	]);
	const proxyCredentials = computed(() => [
		{ value: 'none', label: t('route.noProxyCredential') },
		newCredential.value,
		...(credentials.value?.items.value ?? [])
			.filter(({ type }) => acceptsCredential('proxy', type))
			.map(credentialOption),
	]);

	const proxyIssue = computed(() => {
		const proxy = route.value;
		if (draft.value.type !== 'ssh' || proxy.kind !== 'proxy' || !proxy.credentialId) return;
		if (!credentials.value?.loaded.value) return 'CREDENTIALS_CATALOG_UNAVAILABLE';
		const item = credentials.value.items.value.find(({ id }) => id === proxy.credentialId);
		if (!item) return 'CREDENTIALS_NOT_FOUND';
		if (!acceptsCredential('proxy', item.type)) return 'CONNECTIONS_PROXY_CREDENTIAL_INVALID';
	});

	function selectCredential(destination: Destination, id?: string) {
		if (id === 'create') creatingFor.value = destination;
		else if (destination === 'target') credentialId.value = id;
		else if (route.value.kind === 'proxy') route.value.credentialId = id === 'none' ? null : (id ?? null);
	}

	function finishCreation(item?: Credential) {
		const destination = creatingFor.value;
		creatingFor.value = undefined;
		if (!item || signal.aborted || saving.value || item.type !== 'password') return;
		if (destination === 'target' && draft.value.type === 'vnc') credentialId.value = item.id;
		if (destination === 'proxy' && route.value.kind === 'proxy') route.value.credentialId = item.id;
	}

	const jumpOptions = computed(() =>
		catalog.value.connections
			.filter((item) => canUseAsSshJumpHost(item) && (props.duplicate || item.id !== defaults?.id))
			.map((item) => ({ value: item.id, label: item.name + ' · ' + client.network.value?.formatEndpoint(item) })),
	);
	watch(
		credentials,
		(api) => {
			creatingFor.value = undefined;
			if (api && !api.loaded.value) void api.refresh(signal).catch((cause) => client.report(cause, signal));
		},
		{ immediate: true },
	);

	function applyQuickAddress(raw: string): boolean {
		const parsed = client.network.value?.parseQuickAddress(raw);
		if (!parsed) return false;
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

	const { readingKey, upload } = credentials.value!.usePrivateKeyUpload(
		keyFileInput,
		signal,
		inlineCredential,
		(cause) => client.report(cause, signal),
	);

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
			credentialOpen.value = true;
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

		const { type } = baseCheck.data;
		if (proxyIssue.value) {
			client.report(new Error(proxyIssue.value), signal);
			return;
		}
		let credInput: CredentialInput | undefined;
		if (useInlineCredential) {
			const cred = inlineCredential.value;
			if (!acceptsCredential(type, cred.type)) {
				client.report(new Error('CREDENTIALS_KEY_TYPE_UNSUPPORTED'), signal);
				return;
			}
			credInput = credentials.value?.inlineCredentialInput(
				cred.type,
				cred,
				autoCredentialName.value || resolvedName,
			);
			if (!credInput) {
				client.report(new Error('CREDENTIALS_INVALID_REQUEST'), signal);
				return;
			}
		}
		return { connection: baseCheck.data, credInput };
	}

	async function save() {
		if (saving.value || readingKey.value || signal.aborted) return;
		if (requiresReview.value) return;
		const prepared = prepare();
		if (!prepared) return;
		const { connection, credInput } = prepared;
		const editId = props.duplicate ? undefined : defaults?.id;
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
			const saved = await client.save(connection, editId, props.view, signal, {
				inlineCredential: credInput,
				expectedUpdatedAt: editBase?.updatedAt,
			});
			if (signal.aborted) return;
			if (!saved) {
				requiresReview.value = true;
				inlineCredential.value.password = '';
				inlineCredential.value.privateKey = '';
				inlineCredential.value.passphrase = '';
				return;
			}
			emit('saved', saved);
		} catch (cause) {
			if (signal.aborted) return;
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
		:close-on-escape="!tagOverlay && !creatingFor"
		:close-on-interact-outside="false"
		@close-auto-focus="emit('closeAutoFocus', $event)"
		@update:open="(value) => !value && !saving && !creatingFor && emit('close')"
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
				<UiSelect
					v-if="credentialMode === 'select'"
					v-model:open="credentialOpen"
					:model-value="credentialId"
					:placeholder="
						selectionIssue
							? t('notices.' + selectionIssue)
							: t(ambiguous ? 'chooseCredential' : 'noCredential')
					"
					:invalid="ambiguous || !!selectionIssue"
					:options="credentialOptions"
					:aria-label="t('credential')"
					block
					:disabled="saving || !credentials"
					@update:model-value="selectCredential('target', $event)"
				/>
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
							@change="upload"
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
				<ConnectionRouteFields
					v-model="route"
					:jump-options="jumpOptions"
					:proxy-credentials="proxyCredentials"
					:proxy-issue="proxyIssue && t('notices.' + proxyIssue)"
					@select-credential="selectCredential('proxy', $event)"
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
				:disabled="requiresReview || readingKey"
				loading-animation="spinner"
				><template #leading><Save :size="15" /></template>{{ t('save') }}</UiButton
			></template
		>
	</UiDialog>
	<component
		v-if="creatingFor && credentials"
		:is="credentials.picker"
		:view="view"
		:signal="signal"
		:types="['password']"
		create-only
		@finish="finishCreation"
	/>
</template>
