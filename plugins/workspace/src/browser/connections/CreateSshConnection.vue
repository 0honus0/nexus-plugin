<script setup lang="ts">
	import { useWorkspaceServices } from '../workspace-services.js';

	import './connection-catalog.css';
	import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
	import type { CredentialInput, CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
	import { Terminal, Upload } from '@lucide/vue';
	import { computed, ref, useId, watch } from 'vue';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import { UiButton, UiDialog, UiField, UiInput, UiSelect } from 'nexus-terminal/browser/ui';
	import type { WorkspaceI18n } from '../workspace-i18n.js';

	const { network } = useWorkspaceServices();
	const props = defineProps<{
		open: boolean;
		connections?: ConnectionsClientApi;
		credentials: CredentialsClientApi;
		view: PluginWindowApi;
		i18n: WorkspaceI18n;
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
	const formEl = ref<HTMLFormElement>();
	const keyFileInput = ref<HTMLInputElement>();

	const host = ref('');
	const port = ref('22');
	const name = ref('');
	const addressUsername = ref('');
	const credentialChoice = ref<string>();
	const credentialMode = ref<'select' | 'create'>('select');
	const inlineType = ref<CredentialInput['type']>('password');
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

	const credentialItems = computed(() => (props.credentials.loaded.value ? props.credentials.items.value : []));
	const existingCredential = computed(() =>
		credentialMode.value === 'select'
			? credentialItems.value.find(({ id }) => id === credentialChoice.value)
			: undefined,
	);
	const hasCredential = computed(() => credentialMode.value === 'create' || !!existingCredential.value);
	const labels = computed(() => props.credentials.credentialLabels(credentialItems.value));
	const credentialOptions = computed(() => [
		{ value: 'none', label: t('quickConnect.noCredential') },
		...credentialItems.value.map((item) => ({
			value: item.id,
			label: `${labels.value.get(item.id) ?? item.name} · ${item.username} · ${t('quickConnect.' + item.type + 'Type')}`,
		})),
	]);

	const credentialMatches = computed(() => {
		const username = addressUsername.value;
		const items = credentialItems.value;
		return username ? items.filter((item) => item.username === username) : items;
	});
	const ambiguous = computed(
		() => !credentialChoice.value && !!addressUsername.value && credentialMatches.value.length > 1,
	);

	const missingCredential = computed(
		() => !!credentialChoice.value && credentialChoice.value !== 'none' && !existingCredential.value,
	);
	const autoCredentialName = computed(() => {
		const user = inlineCredential.value.username.trim();
		const destination = host.value.trim();
		return user && destination ? `${user}@${destination}` : name.value.trim() || user || destination;
	});

	const credentialNamePlaceholder = computed(() =>
		autoCredentialName.value
			? t('quickConnect.credentialNameAuto', { fallback: autoCredentialName.value })
			: t('quickConnect.credentialNamePlaceholder'),
	);

	function chooseDefaultCredential(): void {
		if (credentialChosen.value) return;
		const matches = credentialMatches.value;
		credentialChoice.value = matches.length === 1 ? matches[0]!.id : undefined;
		credentialMode.value = !matches.length && props.credentials.loaded.value ? 'create' : 'select';
	}

	function resetForm(): void {
		host.value = '';
		port.value = '22';
		name.value = '';
		addressUsername.value = '';
		command.value = '';
		commandInvalid.value = false;
		credentialChoice.value = undefined;
		credentialMode.value = 'select';
		inlineType.value = 'password';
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

	watch([credentialItems, () => props.credentials.loaded.value], () => {
		if (props.open && !saving.value) chooseDefaultCredential();
	});

	function chooseCredential(value: string | undefined): void {
		credentialChosen.value = true;
		credentialChoice.value = value ?? 'none';
	}

	function chooseMode(mode: 'select' | 'create'): void {
		credentialChosen.value = true;
		credentialMode.value = mode;
	}

	function chooseMethod(method: CredentialInput['type']): void {
		credentialChosen.value = true;
		inlineType.value = method;
	}

	function importCommand(): void {
		if (saving.value || !command.value.trim()) return;
		const parsed = network.parseQuickAddress(command.value, { allowBareHost: true });
		commandInvalid.value = !parsed;
		if (!parsed) return;

		host.value = parsed.host;
		port.value = String(parsed.port ?? 22);
		if (!inlineCredential.value.username.trim() || inlineCredential.value.username === addressUsername.value)
			inlineCredential.value.username = parsed.username ?? '';
		addressUsername.value = parsed.username ?? '';
		chooseDefaultCredential();
	}

	const { readingKey, upload } = props.credentials.usePrivateKeyUpload(
		keyFileInput,
		props.view.signal,
		inlineCredential,
		(cause) => props.report(cause),
	);

	async function submit(connectNow: boolean): Promise<void> {
		const { connections, credentials } = props;
		if (saving.value || readingKey.value || !props.open || props.view.signal.aborted || !connections) return;

		const address = host.value.trim();
		const trimmedHost = /^\[([^\]]+:[^\]]+)\]$/u.exec(address)?.[1] ?? address;
		const numericPort = Number(port.value);

		if (formEl.value && !formEl.value.reportValidity()) return;
		let credInput: CredentialInput | undefined;
		if (credentialMode.value === 'create') {
			credInput = credentials.inlineCredentialInput(
				inlineType.value,
				inlineCredential.value,
				autoCredentialName.value,
			);
			if (!credInput) {
				props.report(
					Object.assign(new Error('CREDENTIALS_INVALID_REQUEST'), { code: 'CREDENTIALS_INVALID_REQUEST' }),
				);
				return;
			}
		} else if (!existingCredential.value && (connectNow || ambiguous.value || missingCredential.value)) {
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
			const linkedCredentialId = existingCredential.value?.id ?? null;
			const created = await connections.create(
				{
					name: name.value.trim() || trimmedHost.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, ''),
					type: 'ssh',
					host: trimmedHost,
					port: numericPort,
					credentialId: linkedCredentialId,
					username: linkedCredentialId || credInput ? '' : addressUsername.value,
					domain: '',
				},
				{ view: props.view, signal: props.view.signal, inlineCredential: credInput },
			);
			if (!current()) return;
			if (!created) {
				resetForm();
				emit('update:open', false);
				return;
			}
			emit('created', created, connectNow && !created.credentialTarget);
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
			<div class="workspace-credential-section">
				<div class="workspace-credential-header">
					<span class="workspace-credential-label">{{ t('quickConnect.credential') }}</span>
					<div class="workspace-segmented" role="group" :aria-label="t('quickConnect.credential')">
						<button
							type="button"
							class="workspace-segmented__item"
							:aria-pressed="credentialMode === 'select'"
							:disabled="saving"
							@click="chooseMode('select')"
						>
							{{ t('quickConnect.selectExistingCredential') }}
						</button>
						<button
							type="button"
							class="workspace-segmented__item"
							:aria-pressed="credentialMode === 'create'"
							:disabled="saving"
							@click="chooseMode('create')"
						>
							{{ t('quickConnect.createNewCredential') }}
						</button>
					</div>
				</div>
				<UiSelect
					v-if="credentialMode === 'select'"
					:model-value="credentialChoice"
					:placeholder="
						missingCredential
							? t('quickConnect.missingCredential')
							: t(ambiguous ? 'quickConnect.chooseCredential' : 'quickConnect.noCredential')
					"
					:invalid="ambiguous || missingCredential"
					:options="credentialOptions"
					:aria-label="t('quickConnect.credential')"
					block
					:disabled="saving"
					@update:model-value="chooseCredential"
				/>
				<div v-else class="workspace-inline-cred" @input="credentialChosen = true">
					<div class="workspace-inline-cred__row">
						<UiField :label="t('quickConnect.credentialUsername')" v-slot="field">
							<UiInput
								v-model="inlineCredential.username"
								:id="field.id"
								required
								maxlength="120"
								autocomplete="off"
								:disabled="saving"
							/>
						</UiField>
						<UiField :label="t('quickConnect.credentialType')" v-slot="field">
							<div
								:id="field.id"
								class="workspace-segmented"
								role="group"
								:aria-label="t('quickConnect.credentialType')"
							>
								<button
									type="button"
									class="workspace-segmented__item"
									:aria-pressed="inlineType === 'password'"
									:disabled="saving"
									@click="chooseMethod('password')"
								>
									{{ t('quickConnect.passwordType') }}
								</button>
								<button
									type="button"
									class="workspace-segmented__item"
									:aria-pressed="inlineType === 'privateKey'"
									:disabled="saving"
									@click="chooseMethod('privateKey')"
								>
									{{ t('quickConnect.privateKeyType') }}
								</button>
							</div>
						</UiField>
					</div>
					<UiField
						v-if="inlineType === 'password'"
						:label="t('quickConnect.credentialPassword')"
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
						<UiField :label="t('quickConnect.credentialPrivateKey')" v-slot="field">
							<textarea
								v-model="inlineCredential.privateKey"
								:id="field.id"
								class="workspace-inline-key"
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
							:aria-label="t('quickConnect.uploadPrivateKey')"
							@change="upload"
						/>
						<UiButton block appearance="soft" :disabled="saving" @click="keyFileInput?.click()">
							<template #leading><Upload :size="15" /></template>{{ t('quickConnect.uploadPrivateKey') }}
						</UiButton>
						<UiField :label="t('quickConnect.credentialPassphrase')" v-slot="field">
							<UiInput
								v-model="inlineCredential.passphrase"
								:id="field.id"
								type="password"
								autocomplete="new-password"
								:disabled="saving"
							/>
						</UiField>
					</template>
					<UiField :label="t('quickConnect.credentialNameOptional')" v-slot="field">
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
		</form>
		<template #footer>
			<UiButton :disabled="saving" @click="emit('update:open', false)">{{ t('cancel') }}</UiButton>
			<UiButton
				:disabled="saving || readingKey"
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
				:disabled="saving || readingKey"
				:loading="saving && saveAction === 'connect'"
				loading-animation="spinner"
			>
				{{ t('quickConnect.saveAndConnect') }}
			</UiButton>
		</template>
	</UiDialog>
</template>
