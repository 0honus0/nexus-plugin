<script setup lang="ts">
	import { credentialLabels } from '../../../../shared/browser/credentials/credential-labels.js';
	import { computed, onMounted, onScopeDispose, ref, useId, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import { UiButton, UiDialog, UiField, UiInput, UiSelect } from 'nexus-terminal/browser/ui';
	import type { ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
	import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
	import type { DesktopProtocol } from '../shared/desktop-session.js';
	import { messages } from './messages.js';

	const props = defineProps<{
		connections: ConnectionsClientApi;
		credentials: CredentialsClientApi;
		view: PluginWindowApi;
		signal: AbortSignal;
	}>();
	const emit = defineEmits<{ close: []; failure: [code: string] }>();
	const { t } = useI18n({ useScope: 'local', messages });
	const formId = useId();
	const defaultPorts = { rdp: '3389', vnc: '5900' } as const;
	const protocolOptions = [
		{ value: 'rdp', label: 'RDP' },
		{ value: 'vnc', label: 'VNC' },
	];
	const protocol = ref<DesktopProtocol>('rdp');
	const name = ref('');
	const host = ref('');
	const port = ref<string>(defaultPorts.rdp);
	const authMode = ref<'saved' | 'password'>('password');
	const credentialId = ref<string>();
	const username = ref('');
	const password = ref('');
	const credentialName = ref('');
	const domain = ref('');
	const saving = ref(false);
	const dialog = new AbortController();
	const signal = AbortSignal.any([props.signal, dialog.signal]);
	const passwords = computed(() =>
		signal.aborted ? [] : props.credentials.items.value.filter(({ type }) => type === 'password'),
	);
	const labels = computed(() => credentialLabels(passwords.value));
	const credentialOptions = computed(() => [
		...(protocol.value === 'vnc' ? [{ value: 'none', label: t('create.noCredential') }] : []),
		...passwords.value.map(({ id, name, username }) => ({
			value: id,
			label: `${labels.value.get(id) ?? name} · ${username}`,
		})),
	]);
	const selectedCredential = computed({
		get: () => {
			if (credentialOptions.value.some(({ value }) => value === credentialId.value)) return credentialId.value;
			return protocol.value === 'vnc' && !credentialId.value ? 'none' : undefined;
		},

		set: (value: string | undefined) => {
			credentialId.value = value;
		},
	});
	const defaultCredentialName = computed(() => {
		const user = username.value.trim();
		const address = host.value.trim();
		return protocol.value === 'rdp' && user && address ? `${user}@${address}` : name.value.trim() || address;
	});

	watch(protocol, (next, previous) => {
		if (port.value === defaultPorts[previous]) port.value = defaultPorts[next];
		credentialId.value = undefined;
		password.value = '';
		authMode.value = next === 'vnc' ? 'saved' : 'password';
	});

	onMounted(() => {
		if (!signal.aborted && !props.credentials.loaded.value) {
			void props.credentials.refresh(signal).catch(() => {
				if (!signal.aborted) emit('failure', 'DESKTOP_CREDENTIALS_UNAVAILABLE');
			});
		}
	});
	onScopeDispose(() => dialog.abort());

	async function save(): Promise<void> {
		if (saving.value || signal.aborted) return;
		const address = host.value.trim().replace(/^\[([^\]]+:[^\]]+)\]$/u, '$1');
		const numericPort = Number(port.value);
		const type = protocol.value;
		const choice = selectedCredential.value;
		const creatingCredential = authMode.value === 'password';
		const connectionName = name.value.trim() || address.slice(0, 120);
		const account = type === 'rdp' ? username.value.trim() : 'vnc';
		if (
			!address ||
			address.length > 253 ||
			/[\s/\\?#@\[\]]/u.test(address) ||
			(address.includes(':') && address.indexOf(':') === address.lastIndexOf(':')) ||
			!Number.isInteger(numericPort) ||
			numericPort < 1 ||
			numericPort > 65535 ||
			(creatingCredential ? !account || !password.value : !choice)
		) {
			emit('failure', 'DESKTOP_CONNECTION_INVALID');
			return;
		}

		saving.value = true;
		let createdCredentialId: string | undefined;
		try {
			let linkedCredentialId = choice && choice !== 'none' ? choice : null;
			if (creatingCredential) {
				const saved = await props.credentials.create(
					{
						type: 'password',
						name: credentialName.value.trim() || defaultCredentialName.value.slice(0, 120),
						username: account,
						password: password.value,
					},
					{ view: props.view, signal, silent: true },
				);
				if (signal.aborted) return;
				createdCredentialId = saved.id;
				linkedCredentialId = saved.id;
				password.value = '';
			}

			await props.connections.create(
				{
					type,
					name: connectionName,
					host: address,
					port: numericPort,
					credentialId: linkedCredentialId,
					username: '',
					domain: type === 'rdp' ? domain.value.trim() : '',
					notes: '',
					tags: [],
				},
				{ view: props.view, signal },
			);
			if (!signal.aborted) emit('close');
		} catch {
			if (signal.aborted) return;
			if (createdCredentialId) {
				credentialId.value = createdCredentialId;
				authMode.value = 'saved';
			}
			emit('failure', 'DESKTOP_CONNECTION_SAVE_FAILED');
		} finally {
			if (!signal.aborted) saving.value = false;
		}
	}
</script>

<template>
	<UiDialog
		:open="true"
		:title="t('addConnection')"
		:close-label="t('close')"
		:close-disabled="saving"
		:close-on-interact-outside="false"
		@update:open="(open) => !open && emit('close')"
	>
		<form :id="formId" class="remote-desktop-create" @submit.prevent="save">
			<div class="remote-desktop-create__name">
				<UiField :label="t('create.name')" v-slot="{ id }">
					<UiInput :id="id" v-model="name" maxlength="120" :disabled="saving" />
				</UiField>
				<UiField :label="t('create.type')" v-slot="{ id }">
					<UiSelect :id="id" v-model="protocol" :options="protocolOptions" block :disabled="saving" />
				</UiField>
			</div>
			<div class="remote-desktop-create__address">
				<UiField :label="t('create.host')" v-slot="{ id }">
					<UiInput
						:id="id"
						v-model="host"
						maxlength="253"
						autocomplete="off"
						:spellcheck="false"
						:disabled="saving"
						required
						autofocus
					/>
				</UiField>
				<UiField :label="t('create.port')" v-slot="{ id }">
					<UiInput
						:id="id"
						:model-value="port"
						type="number"
						inputmode="numeric"
						min="1"
						max="65535"
						step="1"
						:disabled="saving"
						required
						@update:model-value="port = String($event)"
					/>
				</UiField>
			</div>

			<fieldset class="remote-desktop-create__auth">
				<legend>{{ t('create.credential') }}</legend>
				<div class="remote-desktop-mode">
					<UiButton
						:appearance="authMode === 'saved' ? 'soft' : 'ghost'"
						:aria-pressed="authMode === 'saved'"
						:disabled="saving"
						@click="authMode = 'saved'"
						>{{ t('create.savedCredential') }}</UiButton
					>
					<UiButton
						:appearance="authMode === 'password' ? 'soft' : 'ghost'"
						:aria-pressed="authMode === 'password'"
						:disabled="saving"
						@click="authMode = 'password'"
						>{{ t('create.passwordMode') }}</UiButton
					>
				</div>
			</fieldset>
			<UiField v-if="authMode === 'saved'" :label="t('create.savedCredential')" v-slot="{ id }">
				<UiSelect
					:id="id"
					v-model="selectedCredential"
					:options="credentialOptions"
					:placeholder="t('create.chooseCredential')"
					block
					:disabled="saving"
				/>
			</UiField>
			<div v-else class="remote-desktop-create__login" :data-password-only="protocol === 'vnc' || undefined">
				<UiField v-if="protocol === 'rdp'" :label="t('create.username')" v-slot="{ id }">
					<UiInput
						:id="id"
						v-model="username"
						maxlength="120"
						autocomplete="off"
						:disabled="saving"
						required
					/>
				</UiField>
				<UiField :label="t('create.password')" v-slot="{ id }">
					<UiInput
						:id="id"
						v-model="password"
						type="password"
						autocomplete="new-password"
						maxlength="16384"
						:disabled="saving"
						required
					/>
				</UiField>
				<UiField
					class="remote-desktop-create__credential-name"
					:label="t('create.credentialName')"
					v-slot="{ id }"
				>
					<UiInput
						:id="id"
						v-model="credentialName"
						:placeholder="defaultCredentialName"
						maxlength="120"
						:disabled="saving"
					/>
				</UiField>
			</div>

			<UiField v-if="protocol === 'rdp'" :label="t('create.domain')" v-slot="{ id }">
				<UiInput :id="id" v-model="domain" maxlength="120" autocomplete="off" :disabled="saving" />
			</UiField>
		</form>
		<template #footer>
			<UiButton :disabled="saving" @click="emit('close')">{{ t('cancel') }}</UiButton>
			<UiButton :form="formId" :loading="saving" type="submit" tone="primary" appearance="solid">
				{{ t('create.save') }}
			</UiButton>
		</template>
	</UiDialog>
</template>
