<script setup lang="ts">
	import { credentialLabels } from '../credentials/credential-labels.js';
	import { readPrivateKey } from '../credentials/private-key.js';
	import './connection-catalog.css';
	import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
	import type { CredentialInput, CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
	import { Terminal, Upload } from '@lucide/vue';
	import { computed, ref, useId, watch } from 'vue';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import { UiButton, UiDialog, UiField, UiInput, UiSelect } from 'nexus-terminal/browser/ui';
	import { inlineCredentialInput } from './inline-credential.js';
	import { parseQuickAddress } from './ssh-address.mjs';
	import type { ConnectionViewText } from './connection-view-types.js';

	const props = defineProps<{
		open: boolean;
		connections?: ConnectionsClientApi;
		credentials?: CredentialsClientApi;
		view: PluginWindowApi;
		i18n: ConnectionViewText;
		report: (cause: unknown) => void;
	}>();

	const emit = defineEmits<{
		'update:open': [value: boolean];
		created: [connection: Connection, connectNow: boolean];
	}>();

	const { t } = props.i18n;
	const formId = useId();
	const hostId = useId();
	const commandErrorId = useId();
	const authModeName = useId();
	const formEl = ref<HTMLFormElement>();
	const keyFileInput = ref<HTMLInputElement>();

	const host = ref('');
	const port = ref('22');
	const name = ref('');
	const addressUsername = ref('');
	const credentialChoice = ref<string>();
	const savedCredentialChoice = ref<string>();
	const credentialChosen = ref(false);
	const saving = ref(false);
	const saveAction = ref<'save' | 'connect'>('connect');
	const command = ref('');
	const commandInvalid = ref(false);
	const inlineCredential = ref({
		name: '',
		username: '',
		password: '',
		privateKey: '',
		passphrase: '',
	});

	const canInlineCreate = computed(() => !!props.credentials);
	const credentialItems = computed(() => (props.credentials?.loaded.value ? props.credentials.items.value : []));
	const inlineType = computed(() => {
		const choice = credentialChoice.value;
		return canInlineCreate.value && (choice === 'password' || choice === 'privateKey') ? choice : undefined;
	});
	const existingCredential = computed(() => credentialItems.value.find(({ id }) => id === credentialChoice.value));
	const hasCredential = computed(() => !!(inlineType.value || existingCredential.value));
	const authMode = computed(() => inlineType.value ?? 'saved');
	const authModes = computed(
		() =>
			[
				{ value: 'saved', label: t('quickConnect.savedCredential') },
				{ value: 'password', label: t('quickConnect.password') },
				{ value: 'privateKey', label: t('quickConnect.privateKey') },
			] as const,
	);
	const labels = computed(() => credentialLabels(credentialItems.value));
	const credentialOptions = computed(() => [
		...credentialItems.value.map((item) => ({
			value: item.id,
			label: `${labels.value.get(item.id) ?? item.name} · ${item.username} · ${t('quickConnect.' + item.type)}`,
		})),
		{ value: 'none', label: t('quickConnect.noCredential') },
	]);

	const ambiguous = computed(
		() =>
			!credentialChosen.value &&
			!!addressUsername.value &&
			credentialItems.value.filter(({ username }) => username === addressUsername.value).length > 1,
	);

	const autoCredentialName = computed(() => {
		const user = inlineCredential.value.username.trim();
		const destination = host.value.trim();
		return user && destination ? `${user}@${destination}` : name.value.trim() || user || destination;
	});

	function chooseDefaultCredential(): void {
		if (credentialChosen.value) return;
		const username = addressUsername.value;
		const items = credentialItems.value;
		const matches = username ? items.filter((item) => item.username === username) : items;
		if (matches.length === 1) credentialChoice.value = matches[0]!.id;
		else if (!matches.length && canInlineCreate.value && props.credentials?.loaded.value)
			credentialChoice.value = inlineType.value ?? 'password';
		else credentialChoice.value = undefined;
	}

	function resetForm(): void {
		host.value = '';
		port.value = '22';
		name.value = '';
		addressUsername.value = '';
		command.value = '';
		commandInvalid.value = false;
		credentialChoice.value = undefined;
		savedCredentialChoice.value = undefined;
		credentialChosen.value = false;
		inlineCredential.value = { name: '', username: '', password: '', privateKey: '', passphrase: '' };
		if (props.open) chooseDefaultCredential();
	}

	// The window keeps this component mounted when its dialog closes.
	watch(() => props.open, resetForm, { immediate: true });

	watch(
		[() => props.open, () => props.credentials],
		([visible, api], _previous, onCleanup) => {
			if (!visible || !api || props.view.signal.aborted || api.loaded.value) return;
			const controller = new AbortController();
			onCleanup(() => controller.abort());
			const signal = AbortSignal.any([props.view.signal, controller.signal]);
			void api.refresh(signal).catch((cause) => {
				if (!signal.aborted) props.report(cause);
			});
		},
		{ immediate: true },
	);

	watch([credentialItems, () => props.credentials?.loaded.value], () => {
		if (props.open && !saving.value) chooseDefaultCredential();
	});

	function chooseCredential(value: string | undefined): void {
		credentialChosen.value = true;
		credentialChoice.value = value ?? 'none';
		if (!inlineType.value) savedCredentialChoice.value = credentialChoice.value;
	}

	function chooseAuthMode(value: 'saved' | 'password' | 'privateKey'): void {
		if (value !== 'saved' && !inlineType.value) savedCredentialChoice.value = credentialChoice.value;
		chooseCredential(value === 'saved' ? savedCredentialChoice.value : value);
	}

	function importCommand(): void {
		if (saving.value || !command.value.trim()) return;
		const parsed = parseQuickAddress(command.value, { allowBareHost: true });
		commandInvalid.value = !parsed;
		if (!parsed) return;

		host.value = parsed.host;
		port.value = String(parsed.port ?? 22);
		if (!inlineCredential.value.username.trim() || inlineCredential.value.username === addressUsername.value)
			inlineCredential.value.username = parsed.username ?? '';
		addressUsername.value = parsed.username ?? '';
		chooseDefaultCredential();
	}

	async function uploadPrivateKey(event: Event): Promise<void> {
		const input = event.target as HTMLInputElement;
		try {
			const content = await readPrivateKey(input, props.view.signal);
			if (
				props.open &&
				content !== undefined &&
				input === keyFileInput.value &&
				!saving.value &&
				!props.view.signal.aborted
			) {
				inlineCredential.value.privateKey = content;
			}
		} catch (cause) {
			if (props.open && input === keyFileInput.value && !props.view.signal.aborted) props.report(cause);
		}
	}

	async function submit(connectNow: boolean): Promise<void> {
		const { connections, credentials } = props;
		if (saving.value || !props.open || props.view.signal.aborted || !connections) return;

		const address = host.value.trim();
		const trimmedHost = /^\[([^\]]+:[^\]]+)\]$/u.exec(address)?.[1] ?? address;
		const firstColon = trimmedHost.indexOf(':');
		const numericPort = Number(port.value);
		if (
			!trimmedHost ||
			trimmedHost.length > 253 ||
			(firstColon !== -1 && firstColon === trimmedHost.lastIndexOf(':')) ||
			trimmedHost.startsWith('[') ||
			/[\s/\\?#@]/u.test(trimmedHost) ||
			!Number.isInteger(numericPort) ||
			numericPort < 1 ||
			numericPort > 65535
		) {
			props.report(
				Object.assign(new Error('CONNECTIONS_INVALID_REQUEST'), { code: 'CONNECTIONS_INVALID_REQUEST' }),
			);
			return;
		}

		if (formEl.value && !formEl.value.reportValidity()) return;
		const method = inlineType.value;
		let credInput: CredentialInput | undefined;
		if (method) {
			credInput = inlineCredentialInput(method, inlineCredential.value, autoCredentialName.value);
			if (!credInput) {
				props.report(
					Object.assign(new Error('CREDENTIALS_INVALID_REQUEST'), { code: 'CREDENTIALS_INVALID_REQUEST' }),
				);
				return;
			}
		} else if (
			!existingCredential.value &&
			(connectNow || ambiguous.value || (credentialChoice.value && credentialChoice.value !== 'none'))
		) {
			props.report(
				Object.assign(new Error('WORKSPACE_CREDENTIAL_REQUIRED'), { code: 'WORKSPACE_CREDENTIAL_REQUIRED' }),
			);
			return;
		}

		const current = () =>
			!props.view.signal.aborted &&
			props.open &&
			props.connections === connections &&
			props.credentials === credentials;

		saving.value = true;
		saveAction.value = connectNow ? 'connect' : 'save';
		try {
			let linkedCredentialId = existingCredential.value?.id ?? null;
			if (credInput && credentials) {
				const createdCredential = await credentials.create(credInput, {
					view: props.view,
					signal: props.view.signal,
					silent: true,
				});
				if (!current()) return;
				linkedCredentialId = createdCredential.id;
				chooseCredential(createdCredential.id);
				inlineCredential.value.password = '';
				inlineCredential.value.privateKey = '';
				inlineCredential.value.passphrase = '';
			}

			const created = await connections.create(
				{
					name: name.value.trim() || trimmedHost.slice(0, 120),
					type: 'ssh',
					host: trimmedHost,
					port: numericPort,
					credentialId: linkedCredentialId,
					username: linkedCredentialId ? '' : addressUsername.value,
					domain: '',
					notes: '',
					tags: [],
				},
				{ view: props.view, signal: props.view.signal },
			);
			if (!current()) return;
			emit('created', created, connectNow && !!created.credentialId);
		} catch (cause) {
			if (current()) props.report(cause);
		} finally {
			saving.value = false;
		}
	}
</script>
<template>
	<UiDialog
		:open="open"
		class="workspace-create-dialog"
		:title="t('quickConnect.title')"
		:close-label="t('close')"
		size="md"
		:close-disabled="saving"
		:close-on-interact-outside="false"
		@update:open="(value) => !saving && emit('update:open', value)"
	>
		<form
			ref="formEl"
			:id="formId"
			class="workspace-create-form"
			novalidate
			@submit.prevent="submit(hasCredential)"
		>
			<UiField class="workspace-create-import" :label="t('quickConnect.command')" v-slot="field">
				<UiInput
					v-model="command"
					:id="field.id"
					:placeholder="t('quickConnect.commandPlaceholder')"
					:aria-describedby="commandInvalid ? commandErrorId : undefined"
					:invalid="commandInvalid"
					maxlength="1024"
					autocomplete="off"
					spellcheck="false"
					:disabled="saving"
					@update:model-value="commandInvalid = false"
					@keydown.enter.prevent="importCommand"
				>
					<template #leading><Terminal :size="16" aria-hidden="true" /></template>
					<template #trailing>
						<UiButton
							type="button"
							appearance="ghost"
							:disabled="saving || !command.trim()"
							@click="importCommand"
						>
							{{ t('quickConnect.applyCommand') }}
						</UiButton>
					</template>
				</UiInput>
				<p v-if="commandInvalid" :id="commandErrorId" role="status">{{ t('quickConnect.invalidCommand') }}</p>
			</UiField>
			<div class="workspace-create-destination">
				<UiField :label="t('quickConnect.name')" v-slot="field">
					<UiInput
						v-model="name"
						:id="field.id"
						:placeholder="t('quickConnect.namePlaceholder')"
						maxlength="120"
						:disabled="saving"
					/>
				</UiField>
				<div class="workspace-create-address">
					<UiField :id="hostId" :label="t('quickConnect.host')">
						<UiInput
							v-model="host"
							:id="hostId"
							:placeholder="t('quickConnect.hostPlaceholder')"
							required
							maxlength="255"
							autocomplete="off"
							spellcheck="false"
							:disabled="saving"
						/>
					</UiField>
					<UiField :label="t('quickConnect.port')" v-slot="field">
						<UiInput
							:model-value="port"
							:id="field.id"
							type="number"
							inputmode="numeric"
							required
							min="1"
							max="65535"
							step="1"
							:disabled="saving"
							@update:model-value="port = String($event)"
						/>
					</UiField>
				</div>
			</div>
			<fieldset v-if="canInlineCreate" class="workspace-create-auth">
				<legend>{{ t('quickConnect.credential') }}</legend>
				<div class="workspace-create-auth__bar">
					<label v-for="option in authModes" :key="option.value">
						<input
							type="radio"
							:name="authModeName"
							:checked="authMode === option.value"
							:disabled="saving"
							@change="chooseAuthMode(option.value)"
						/>
						<span>{{ option.label }}</span>
					</label>
				</div>
			</fieldset>
			<UiField
				v-if="authMode === 'saved'"
				:label="t(canInlineCreate ? 'quickConnect.savedCredential' : 'quickConnect.credential')"
				v-slot="field"
			>
				<UiSelect
					:id="field.id"
					:model-value="credentialChoice"
					:placeholder="t(ambiguous ? 'quickConnect.savedCredential' : 'quickConnect.noCredential')"
					:invalid="ambiguous"
					:options="credentialOptions"
					block
					:disabled="saving"
					@update:model-value="chooseCredential"
				/>
			</UiField>
			<div
				v-if="inlineType"
				class="workspace-inline-cred"
				:data-auth="inlineType"
				@input="credentialChosen = true"
			>
				<UiField class="workspace-inline-username" :label="t('quickConnect.username')" v-slot="field">
					<UiInput
						v-model="inlineCredential.username"
						:id="field.id"
						required
						maxlength="120"
						autocomplete="off"
						:disabled="saving"
					/>
				</UiField>
				<UiField v-if="inlineType === 'password'" :label="t('quickConnect.password')" v-slot="field">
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
					<UiField
						class="workspace-key-field"
						:label="t('quickConnect.privateKey')"
						:hint="t('quickConnect.uploadHint')"
						v-slot="field"
					>
						<UiButton
							type="button"
							density="compact"
							class="workspace-key-file"
							:disabled="saving"
							@click="keyFileInput?.click()"
						>
							<template #leading><Upload :size="14" /></template>{{ t('quickConnect.uploadPrivateKey') }}
						</UiButton>
						<textarea
							v-model="inlineCredential.privateKey"
							:id="field.id"
							:aria-describedby="field.describedby"
							:placeholder="t('quickConnect.pastePrivateKey')"
							class="workspace-inline-key"
							required
							rows="3"
							spellcheck="false"
							autocomplete="off"
							:disabled="saving"
						/>
						<input
							ref="keyFileInput"
							type="file"
							hidden
							:aria-label="t('quickConnect.uploadPrivateKey')"
							@change="uploadPrivateKey"
						/>
					</UiField>
					<UiField :label="t('quickConnect.passphrase')" v-slot="field">
						<UiInput
							v-model="inlineCredential.passphrase"
							:id="field.id"
							type="password"
							autocomplete="new-password"
							:disabled="saving"
						/>
					</UiField>
				</template>
				<UiField class="workspace-inline-cred-name" :label="t('quickConnect.credentialName')" v-slot="field">
					<UiInput
						v-model="inlineCredential.name"
						:id="field.id"
						:placeholder="autoCredentialName || t('quickConnect.credentialNamePlaceholder')"
						maxlength="120"
						:disabled="saving"
					/>
				</UiField>
			</div>
		</form>
		<template #footer>
			<UiButton :disabled="saving" @click="emit('update:open', false)">{{ t('cancel') }}</UiButton>
			<UiButton
				:disabled="saving"
				:loading="saving && saveAction === 'save'"
				loading-animation="spinner"
				:tone="hasCredential ? 'neutral' : 'primary'"
				:appearance="hasCredential ? 'soft' : 'solid'"
				@click="submit(false)"
			>
				{{ t('save') }}
			</UiButton>
			<UiButton
				v-if="hasCredential"
				:form="formId"
				type="submit"
				tone="primary"
				appearance="solid"
				:disabled="saving"
				:loading="saving && saveAction === 'connect'"
				loading-animation="spinner"
			>
				{{ t('quickConnect.saveAndConnect') }}
			</UiButton>
		</template>
	</UiDialog>
</template>
