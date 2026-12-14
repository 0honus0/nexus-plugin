<script setup lang="ts">
	import { readPrivateKey } from '../../../../shared/browser/credentials/private-key.js';
	import { ref, computed, useId, onScopeDispose, watch } from 'vue';
	import type { PluginViewApi } from 'nexus-terminal/browser';
	import { useI18n } from 'vue-i18n';
	import { Save, Upload, KeyRound, LockKeyhole } from '@lucide/vue';
	import { UiDialog, UiButton, UiInput, UiField } from 'nexus-terminal/browser/ui';
	import { CredentialInputSchema, CredentialPatchSchema, type Credential } from '../shared/credentials-types';
	import { CredentialCreation } from './credential-creation.js';
	import type { CredentialsClient } from './credentials-client-api.js';
	const props = defineProps<{
			runtime: CredentialsClient;
			credential?: Credential;
			view: PluginViewApi;
			signal?: AbortSignal;
			types?: readonly Credential['type'][];
		}>(),
		emit = defineEmits<{ close: []; closeAutoFocus: [event: Event]; saved: [item: Credential] }>();
	const scope = new AbortController();
	const active = AbortSignal.any([scope.signal, props.view.signal, ...(props.signal ? [props.signal] : [])]);
	onScopeDispose(() => scope.abort());
	const { t } = useI18n({ useScope: 'parent' });
	const form = useId(),
		file = ref<HTMLInputElement>(),
		saving = ref(false),
		clear = ref(false);
	const draft = ref({
		name: props.credential?.name ?? '',
		username: props.credential?.username ?? '',
		type: props.credential?.type ?? props.types?.[0] ?? 'password',
		password: '',
		privateKey: '',
		passphrase: '',
	});
	const creation = props.credential ? undefined : new CredentialCreation();
	if (creation) watch(draft, () => creation.changed(), { deep: true, flush: 'sync' });
	const changedType = computed(() => !props.credential || props.credential.type !== draft.value.type);
	const methods = computed(() => [
		{ value: 'password', label: t('passwordType'), icon: LockKeyhole },
		{ value: 'privateKey', label: t('privateKeyType'), icon: KeyRound },
	]);

	async function upload(event: Event) {
		const input = event.target as HTMLInputElement;
		try {
			const content = await readPrivateKey(input, active);
			if (content !== undefined && input === file.value && !saving.value && !active.aborted) {
				draft.value.privateKey = content;
			}
		} catch (cause) {
			if (input === file.value && !active.aborted) props.runtime.report(cause, active);
		}
	}

	async function save() {
		if (saving.value || active.aborted) return;
		saving.value = true;
		try {
			const d = draft.value;
			if (props.types && !props.types.includes(d.type)) throw new Error('CREDENTIALS_INVALID_REQUEST');
			const value: Record<string, unknown> = { name: d.name, username: d.username, type: d.type };
			if (d.type === 'password') {
				if (d.password || changedType.value) value.password = d.password;
			} else {
				if (d.privateKey || changedType.value) value.privateKey = d.privateKey;
				if (d.passphrase || changedType.value || clear.value)
					value.passphrase = clear.value ? null : d.passphrase || null;
			}
			const schema = props.credential ? CredentialPatchSchema : CredentialInputSchema,
				parsed = schema.safeParse(value);
			if (!parsed.success) throw new Error('CREDENTIALS_INVALID_REQUEST');
			const saved = await props.runtime.save(parsed.data, props.credential?.id, props.view, {
				signal: active,
				expectedUpdatedAt: props.credential?.updatedAt,
				creation,
			});
			if (active.aborted) return;
			draft.value.password = '';
			draft.value.privateKey = '';
			draft.value.passphrase = '';
			emit('saved', saved);
			emit('close');
		} catch (e) {
			if (!active.aborted) props.runtime.report(e, active);
		} finally {
			saving.value = false;
		}
	}
</script>
<template>
	<UiDialog
		class="plugin-catalog-editor credentials-editor"
		size="md"
		:open="true"
		:title="t(credential ? 'edit' : 'add')"
		:close-label="t('close')"
		:close-disabled="saving"
		:close-on-interact-outside="false"
		@close-auto-focus="emit('closeAutoFocus', $event)"
		@update:open="(value) => !value && emit('close')"
	>
		<form :id="form" class="credentials-form" @submit.prevent="save">
			<UiField :label="t('name')" v-slot="f">
				<UiInput v-model="draft.name" :id="f.id" required maxlength="120" autofocus :disabled="saving" />
			</UiField>
			<UiField :label="t('username')" v-slot="f">
				<UiInput
					v-model="draft.username"
					:id="f.id"
					required
					maxlength="120"
					autocomplete="off"
					:disabled="saving"
				/>
			</UiField>
			<fieldset v-if="!types || types.length > 1" class="credentials-method" :disabled="saving">
				<legend>{{ t('type') }}</legend>
				<div class="credentials-options credentials-options--editor">
					<label v-for="option in methods" :key="option.value" class="credentials-option">
						<input v-model="draft.type" type="radio" :name="form + '-type'" :value="option.value" />
						<component :is="option.icon" :size="15" aria-hidden="true" />{{ option.label }}
					</label>
				</div>
			</fieldset>
			<UiField
				v-if="draft.type === 'password'"
				:label="t('password')"
				:hint="changedType ? '' : t('keepSecret')"
				v-slot="f"
				><UiInput
					v-model="draft.password"
					:id="f.id"
					type="password"
					:aria-describedby="f.describedby"
					:required="changedType"
					autocomplete="new-password"
					:disabled="saving"
			/></UiField>
			<template v-else>
				<UiField :label="t('privateKey')" :hint="changedType ? '' : t('keepSecret')" v-slot="f">
					<textarea
						:disabled="saving"
						v-model="draft.privateKey"
						:id="f.id"
						class="credentials-key"
						:required="changedType"
						rows="5"
						autocapitalize="off"
						autocorrect="off"
						spellcheck="false"
						autocomplete="off"
						:aria-describedby="f.describedby"
					/>
				</UiField>
				<input
					ref="file"
					:id="form + '-key-file'"
					:aria-label="t('upload')"
					type="file"
					hidden
					@change="upload"
				/><UiButton block :disabled="saving" appearance="soft" @click="file?.click()"
					><Upload :size="16" />{{ t('upload') }}</UiButton
				>
				<UiField :label="t('passphrase')" :hint="changedType ? '' : t('keepSecret')" v-slot="f"
					><UiInput
						v-model="draft.passphrase"
						:id="f.id"
						type="password"
						:aria-describedby="f.describedby"
						:disabled="clear || saving"
						autocomplete="new-password"
				/></UiField>
				<label v-if="credential?.hasPassphrase" class="credentials-clear"
					><input v-model="clear" :id="form + '-clear-passphrase'" type="checkbox" :disabled="saving" />{{
						t('clearPassphrase')
					}}</label
				></template
			>
		</form>
		<template #footer
			><UiButton :disabled="saving" @click="emit('close')">{{ t('cancel') }}</UiButton
			><UiButton
				:form="form"
				type="submit"
				tone="primary"
				appearance="solid"
				:loading="saving"
				loading-animation="spinner"
				><template #leading><Save :size="15" /></template>{{ t('save') }}</UiButton
			></template
		>
	</UiDialog>
</template>
