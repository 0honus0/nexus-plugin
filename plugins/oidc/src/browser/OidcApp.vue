<script setup lang="ts">
	import { Copy, KeyRound, Link2, Save, Trash2 } from '@lucide/vue';
	import type { PluginWindowProps } from 'nexus-terminal/browser';
	import {
		UiBadge,
		UiButton,
		UiDialog,
		UiField,
		UiInput,
		UiSelect,
		UiLoadingTiles,
		UiEmptyState,
	} from 'nexus-terminal/browser/ui';
	import { computed, onMounted, onScopeDispose, ref, useId, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		OidcBindingInputSchema,
		OidcIssuerInputSchema,
		OidcOriginSchema,
		type OidcStatus,
		type OidcBindingInput,
	} from '../shared/oidc-http-types.js';
	import { messages } from './messages.js';
	import {
		bindOidcAccount,
		oidcFailureCode,
		reportOidcFailure,
		requestOidcConfiguration,
	} from './oidc-client-api.js';

	const { context, view } = defineProps<PluginWindowProps>();
	const { t } = useI18n({ useScope: 'local', messages });
	const providerTitleId = useId();
	const signInTitleId = useId();
	const issuerExample = 'https://id.example.com';
	const checkedIssuer = ref(false);
	const checkedOrigin = ref(false);
	const status = ref<OidcStatus>();
	const emptyForm = {
		issuer: '',
		origin: location.origin,
		clientId: '',
		authMethod: 'client_secret_basic',
		clientSecret: '',
	} as const satisfies OidcBindingInput;
	const form = ref<OidcBindingInput>({ ...emptyForm });
	const working = ref(false);
	const binding = ref(false);
	const reading = ref(false);
	let bindingRequest: AbortController | undefined;
	const formDisabled = computed(() => !status.value || working.value || binding.value);
	const confirming = ref(false);
	const methods = computed(() => [
		{ value: 'client_secret_basic', label: t('basicAuthentication') },
		{ value: 'client_secret_post', label: t('bodyAuthentication') },
		{ value: 'none', label: t('publicClient') },
	]);
	const redirectUri = computed(() => {
		const origin = OidcOriginSchema.safeParse(form.value.origin);
		const path = status.value?.callbackPath;
		return origin.success && path ? new URL(path, origin.data).href : '';
	});
	const invalidIssuer = computed(
		() => checkedIssuer.value && !OidcIssuerInputSchema.safeParse(form.value.issuer).success,
	);
	const otherOrigin = computed(
		() => OidcOriginSchema.safeParse(form.value.origin).success && form.value.origin !== location.origin,
	);
	const invalidOrigin = computed(
		() => otherOrigin.value || (checkedOrigin.value && !OidcOriginSchema.safeParse(form.value.origin).success),
	);
	const bindingInput = computed(() =>
		OidcBindingInputSchema.safeParse(
			form.value.authMethod === 'none' ? { ...form.value, clientSecret: undefined } : form.value,
		),
	);
	const invalidSecret = computed(
		() => bindingInput.value.error?.issues.some((issue) => issue.path[0] === 'clientSecret') ?? false,
	);
	const keepSecret = computed(() => {
		const saved = status.value?.config;
		return (
			saved &&
			saved.authMethod !== 'none' &&
			saved.issuer === OidcIssuerInputSchema.safeParse(form.value.issuer).data &&
			saved.clientId === form.value.clientId.trim()
		);
	});

	const needsSecret = computed(
		() => form.value.authMethod !== 'none' && !keepSecret.value && !form.value.clientSecret,
	);
	const secretHint = computed(() => {
		if (invalidSecret.value) return t('secretTooLong');
		if (keepSecret.value) return t('keepSecret');
		return needsSecret.value ? t('needsSecret') : undefined;
	});
	const canBind = computed(
		() => !formDisabled.value && bindingInput.value.success && !otherOrigin.value && !needsSecret.value,
	);

	function apply(value: OidcStatus) {
		// A popup can finish while a clear dialog for the old binding is open.
		confirming.value = false;
		checkedIssuer.value = false;
		checkedOrigin.value = false;
		status.value = value;
		if (!value.config) {
			form.value = { ...emptyForm };
			return;
		}
		const { subject: _subject, ...provider } = value.config;
		form.value = { ...provider, clientSecret: '' };
	}

	async function refreshStatus() {
		if (reading.value || view.signal.aborted) return;
		reading.value = true;
		try {
			const initial = await requestOidcConfiguration(context.app.http, 'GET', view.signal);
			view.signal.throwIfAborted();
			apply(initial);
		} catch (cause) {
			reportOidcFailure(context, cause, view.signal);
		} finally {
			reading.value = false;
		}
	}

	onMounted(refreshStatus);

	async function mutationFailed(cause: unknown, signal: AbortSignal) {
		if (signal.aborted || view.signal.aborted || context.signal.aborted) return;
		reportOidcFailure(context, cause, signal);
		if (oidcFailureCode(cause) !== 'OIDC_CONFIGURATION_CHANGED') return;
		// Never reuse a stale confirmation after a competing save. An
		// unsuccessful refresh leaves only the existing manual retry action.
		confirming.value = false;
		status.value = undefined;
		form.value = { ...emptyForm };
		await refreshStatus();
	}

	function cancelBinding() {
		bindingRequest?.abort();
		bindingRequest = undefined;
		binding.value = false;
	}

	watch(
		form,
		() => {
			if (bindingRequest && !binding.value) cancelBinding();
		},
		{ deep: true, flush: 'sync' },
	);

	function pageShown(event: PageTransitionEvent) {
		if (event.persisted) cancelBinding();
	}

	onMounted(() => window.addEventListener('pageshow', pageShown));
	onScopeDispose(() => {
		window.removeEventListener('pageshow', pageShown);
		cancelBinding();
	});

	async function bind() {
		const input = bindingInput.value;
		const snapshot = status.value;
		if (!snapshot || !canBind.value || !input.success) return;
		cancelBinding();
		const request = new AbortController();
		bindingRequest = request;
		const signal = AbortSignal.any([view.signal, context.signal, request.signal]);
		binding.value = true;
		try {
			const next = await bindOidcAccount(context, view, input.data, snapshot.revision, signal, (waiting) => {
				if (bindingRequest === request) binding.value = !waiting;
			});
			signal.throwIfAborted();
			apply(next);
			context.app.log.report({ level: 'info', code: 'OIDC_ACCOUNT_BOUND', userVisible: true });
		} catch (cause) {
			await mutationFailed(cause, signal);
		} finally {
			if (bindingRequest === request) {
				bindingRequest = undefined;
				binding.value = false;
			}
		}
	}

	async function remove() {
		const snapshot = status.value;
		if (!confirming.value || !snapshot?.config || working.value) return;
		cancelBinding();
		working.value = true;
		try {
			const next = await context.app.tasks.run(
				(signal) => requestOidcConfiguration(context.app.http, 'DELETE', signal, snapshot.revision),
				{ view },
			);
			view.signal.throwIfAborted();
			apply(next);
			context.app.log.report({ level: 'info', code: 'OIDC_CONFIG_REMOVED', userVisible: true });
		} catch (cause) {
			await mutationFailed(cause, view.signal);
		} finally {
			working.value = false;
		}
	}

	async function copyRedirect(uri: string) {
		try {
			await navigator.clipboard.writeText(uri);
			view.signal.throwIfAborted();
			context.app.log.report({ level: 'info', code: 'OIDC_CALLBACK_COPIED', userVisible: true });
		} catch (cause) {
			reportOidcFailure(context, cause, view.signal);
		}
	}
</script>

<template>
	<form
		class="oidc-app"
		:class="{ 'oidc-app--reading': reading }"
		:aria-busy="working || binding || reading"
		@submit.prevent="bind"
	>
		<UiLoadingTiles v-if="reading" :label="t('loading')" />
		<UiEmptyState v-else-if="!status" :icon="KeyRound" :title="t('unavailable')">
			<UiButton @click="refreshStatus">{{ t('retry') }}</UiButton>
		</UiEmptyState>
		<div v-else class="oidc-card">
			<section class="oidc-section" :aria-labelledby="providerTitleId">
				<header class="oidc-section__header">
					<h2 :id="providerTitleId" class="oidc-section__title">
						<span class="oidc-section__icon" aria-hidden="true"><KeyRound :size="15" /></span>
						{{ t('provider') }}
					</h2>
					<UiBadge v-if="status?.config" tone="success" dot>{{ t('configured') }}</UiBadge>
				</header>
				<div class="oidc-fields">
					<UiField
						class="oidc-field-full"
						:label="t('issuer')"
						:hint="invalidIssuer ? t('invalidIssuer') : undefined"
						v-slot="issuerField"
					>
						<UiInput
							:id="issuerField.id"
							:invalid="invalidIssuer"
							:aria-describedby="issuerField.describedby"
							@blur="checkedIssuer = true"
							maxlength="2048"
							v-model="form.issuer"
							type="url"
							:placeholder="issuerExample"
							:disabled="formDisabled"
							required
						/>
					</UiField>
					<UiField :label="t('clientId')" v-slot="{ id }">
						<UiInput :id="id" v-model="form.clientId" maxlength="255" :disabled="formDisabled" required />
					</UiField>
					<UiField :label="t('authMethod')" v-slot="{ id }">
						<UiSelect
							v-model="form.authMethod"
							:id="id"
							:options="methods"
							:disabled="formDisabled"
							block
						/>
					</UiField>
					<UiField
						v-if="form.authMethod !== 'none'"
						class="oidc-field-full"
						:label="t('clientSecret')"
						:hint="secretHint"
						v-slot="{ id, describedby }"
					>
						<UiInput
							:id="id"
							v-model="form.clientSecret"
							:invalid="invalidSecret"
							maxlength="4096"
							:required="!keepSecret"
							type="password"
							autocomplete="new-password"
							:disabled="formDisabled"
							:aria-describedby="describedby"
						/>
					</UiField>
				</div>
			</section>
			<section class="oidc-section oidc-redirects" :aria-labelledby="signInTitleId">
				<header class="oidc-section__header">
					<h2 :id="signInTitleId" class="oidc-section__title">
						<span class="oidc-section__icon" aria-hidden="true"><Link2 :size="15" /></span>
						{{ t('signIn') }}
					</h2>
				</header>
				<UiField
					:label="t('origin')"
					:hint="otherOrigin ? t('otherOrigin') : invalidOrigin ? t('invalidOrigin') : undefined"
					v-slot="{ id, describedby }"
				>
					<UiInput
						:id="id"
						v-model="form.origin"
						:invalid="invalidOrigin"
						:aria-describedby="describedby"
						@blur="checkedOrigin = true"
						maxlength="512"
						type="url"
						:disabled="formDisabled"
						required
					/>
				</UiField>
				<UiField :label="t('callback')" v-slot="{ id }">
					<UiInput
						:id="id"
						:model-value="redirectUri"
						type="url"
						:title="redirectUri"
						:disabled="!redirectUri"
						readonly
					>
						<template #trailing>
							<UiButton
								type="button"
								appearance="ghost"
								density="compact"
								icon-only
								:aria-label="t('copy', { name: t('callback') })"
								:title="t('copy', { name: t('callback') })"
								:disabled="!redirectUri"
								@click="copyRedirect(redirectUri)"
							>
								<Copy :size="15" />
							</UiButton>
						</template>
					</UiInput>
				</UiField>
			</section>
			<footer class="oidc-footer" :class="{ 'oidc-footer--split': !!status?.config }">
				<UiButton
					v-if="status?.config"
					class="oidc-footer__clear"
					type="button"
					appearance="ghost"
					tone="danger"
					:disabled="formDisabled"
					@click="confirming = true"
				>
					<template #leading><Trash2 :size="15" aria-hidden="true" /></template>
					{{ t('remove') }}
				</UiButton>
				<UiButton
					v-if="!status && !reading"
					class="oidc-footer__action"
					type="button"
					appearance="ghost"
					@click="refreshStatus"
				>
					{{ t('retry') }}
				</UiButton>
				<UiButton
					v-else
					class="oidc-footer__save"
					type="submit"
					appearance="ghost"
					loading-animation="spinner"
					:loading="binding"
					:disabled="!canBind"
				>
					<template #leading><Save :size="16" aria-hidden="true" /></template>
					{{ t('save') }}
				</UiButton>
			</footer>
		</div>
		<UiDialog
			:open="confirming"
			size="sm"
			:close-disabled="working"
			:title="t('removeTitle')"
			:description="t('removeDescription')"
			:close-label="t('close')"
			@update:open="confirming = $event"
		>
			<div v-if="status?.config" class="oidc-clear-target">
				<strong>{{ status.config.issuer }}</strong>
				<span>{{ status.config.clientId }}</span>
			</div>
			<template #footer>
				<UiButton :disabled="working" @click="confirming = false">{{ t('cancel') }}</UiButton>
				<UiButton tone="danger" appearance="solid" :loading="working" @click="remove">{{
					t('clear')
				}}</UiButton>
			</template>
		</UiDialog>
	</form>
</template>

<style scoped>
	.oidc-app {
		container-type: inline-size;
		max-width: 680px;
		margin-inline: auto;
		padding: clamp(16px, 4vw, 24px);
	}

	.oidc-app--reading {
		display: grid;
		min-block-size: 100%;
		place-items: center;
	}

	.oidc-card {
		min-inline-size: 0;
		overflow: hidden;
		border: 1px solid color-mix(in srgb, var(--ui-border) 82%, transparent);
		border-radius: 16px;
		background: var(--ui-surface);
		box-shadow: 0 2px 10px color-mix(in srgb, #241b35 5%, transparent);
	}

	.oidc-section {
		display: grid;
		gap: 16px;
		padding: 18px 20px;
	}

	.oidc-section + .oidc-section {
		border-block-start: 1px solid color-mix(in srgb, var(--ui-border) 72%, transparent);
	}

	.oidc-section__header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
	}

	.oidc-section__title {
		display: flex;
		align-items: center;
		gap: 10px;
		margin: 0;
		min-inline-size: 0;
		font-size: 14.5px;
		font-weight: 600;
		color: var(--ui-text);
	}

	.oidc-section__icon {
		display: grid;
		place-items: center;
		flex: none;
		inline-size: 28px;
		block-size: 28px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--ui-primary) 12%, var(--ui-surface));
		color: var(--ui-primary);
	}

	.oidc-fields {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		align-items: start;
		gap: 14px 16px;
	}

	.oidc-field-full {
		grid-column: 1 / -1;
	}

	.oidc-footer {
		--oidc-divider: color-mix(in srgb, var(--ui-border) 74%, transparent);
		--ui-button-height: 46px;
		--ui-button-background: var(--ui-surface);
		--ui-button-disabled-background: var(--ui-surface);
		--ui-button-disabled-text: color-mix(in srgb, var(--ui-muted) 72%, transparent);
		--ui-button-disabled-backdrop-filter: none;
		--ui-button-border: transparent;
		--ui-button-disabled-border: transparent;
		--ui-button-radius: 0;
		--ui-button-padding-inline: 12px;

		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 1px;
		border-block-start: 1px solid var(--oidc-divider);
		background: var(--oidc-divider);
	}

	.oidc-footer--split {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}

	.oidc-footer :deep([data-ui='button']:focus-visible) {
		outline-offset: -4px;
	}

	.oidc-footer__save {
		--ui-button-text: var(--ui-primary);
		--ui-button-active-background: color-mix(in srgb, var(--ui-primary) 13%, var(--ui-surface));
	}

	.oidc-footer__clear {
		--ui-button-text: color-mix(in srgb, var(--ui-danger) 86%, var(--ui-text));
		--ui-button-active-background: color-mix(in srgb, var(--ui-danger) 12%, var(--ui-surface));
	}

	.oidc-footer__action {
		--ui-button-text: var(--ui-text);
		--ui-button-active-background: color-mix(in srgb, var(--ui-text) 10%, var(--ui-surface));
	}

	@media (hover: hover) {
		.oidc-footer__save {
			--ui-button-hover-background: color-mix(in srgb, var(--ui-primary) 8%, var(--ui-surface));
		}

		.oidc-footer__clear {
			--ui-button-hover-background: color-mix(in srgb, var(--ui-danger) 8%, var(--ui-surface));
		}

		.oidc-footer__action {
			--ui-button-hover-background: color-mix(in srgb, var(--ui-text) 6%, var(--ui-surface));
		}
	}

	.oidc-clear-note {
		margin: 0;
		color: var(--ui-muted);
		font-size: 13px;
		line-height: 1.6;
	}

	@container (max-width: 32rem) {
		.oidc-section {
			padding: 15px 14px;
		}

		.oidc-fields {
			grid-template-columns: minmax(0, 1fr);
		}
	}

	@container (max-width: 28rem) {
		.oidc-footer {
			--ui-button-padding-inline: 8px;
			--ui-button-gap: 6px;
		}

		.oidc-footer--split :deep([data-ui-part='button-content']) {
			min-inline-size: 0;
			white-space: normal;
			text-wrap: balance;
			line-height: 1.2;
		}
	}

	.oidc-clear-target {
		display: grid;
		gap: 4px;
		overflow-wrap: anywhere;
		font-size: 14px;
		color: var(--ui-text);
	}
</style>
