<script setup lang="ts">
	import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { FileUp } from '@lucide/vue';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import { UiButton, UiDialog, UiField, UiInput, UiSelect } from 'nexus-terminal/browser/ui';
	import { credentialLabels } from '../../../../shared/browser/credentials/credential-labels.js';
	import type { Connection } from '../shared/connection-types.js';
	import { connectionEndpoint } from './connection-presentation.js';
	import {
		editProfiles,
		exportProfiles,
		importProfiles,
		InvalidProfile,
		type BatchField,
		type BatchRow,
	} from './connection-batch.js';
	import { acceptsCredential } from './credential-selection.js';
	import { useConnections } from './connections-view.js';
	import ConnectionBatchChecks from './ConnectionBatchChecks.vue';

	const props = defineProps<{ view: PluginWindowApi; items: readonly Connection[]; importing: boolean }>();
	const emit = defineEmits<{ close: []; closeAutoFocus: [event: Event] }>();
	const { t } = useI18n({ useScope: 'parent' });
	const client = useConnections();
	const lifetime = new AbortController();
	const signal = AbortSignal.any([lifetime.signal, props.view.signal]);
	onScopeDispose(() => lifetime.abort());

	const file = ref<HTMLInputElement>();
	const source = ref('');
	const reading = ref(false);
	const error = ref('');
	const saving = ref(false);
	const stopped = ref(false);
	const completed = ref(new Set<number>());
	const plan = shallowRef<BatchRow[]>();
	const selected = ref(new Set<string>());
	const items = computed(() => props.items.filter((item) => selected.value.has(item.id)));
	const mode = ref('edit');
	const modes = computed(() => ['edit', 'export', 'check'].map((value) => ({ value, label: t('batch.' + value) })));
	const field = ref<BatchField>('addTag');
	const value = ref('');
	const inspected = ref(false);
	const fields = computed(() => {
		const keys: BatchField[] = ['addTag', 'tags', 'notes', 'port', 'credential'];
		if (items.value.every((item) => !item.credentialId && item.type !== 'vnc')) keys.push('username');
		if (items.value.every((item) => item.type === 'rdp')) keys.push('domain');
		if (items.value.every((item) => item.type === 'ssh')) keys.push('route');
		return keys.map((key) => ({ value: key, label: t('batch.fields.' + key) }));
	});
	const credentials = computed(() =>
		client.credentials.value?.loaded.value ? client.credentials.value.items.value : [],
	);
	const options = computed(() => {
		if (field.value === 'route') {
			const choices = [{ value: 'direct', label: t('route.modes.direct') }];
			for (const { id, route, name } of client.catalog.value.connections) {
				if (route?.kind !== 'proxy') continue;
				const auth = route.credentialId ? t('route.proxyCredential') : t('route.noProxyCredential');
				choices.push({
					value: id,
					label: [name, t('route.modes.' + route.protocol), connectionEndpoint(route), auth].join(' · '),
				});
			}
			return choices;
		}
		const protocols = [...new Set(items.value.map((item) => item.type))];
		const labels = credentialLabels(credentials.value);
		return [
			{ value: 'none', label: t('noCredential') },
			...credentials.value
				.filter((credential) => protocols.every((protocol) => acceptsCredential(protocol, credential.type)))
				.map((credential) => ({
					value: credential.id,
					label:
						(labels.get(credential.id) ?? credential.name) +
						' · ' +
						credential.username +
						' · ' +
						t(credential.type === 'password' ? 'passwordType' : 'privateKeyType'),
				})),
		];
	});
	const choice = computed(() => field.value === 'credential' || field.value === 'route');
	const canSubmit = computed(() => {
		if (props.importing) return !!source.value.trim();
		if (!items.value.length) return false;
		if (mode.value !== 'edit') return true;
		if (choice.value) return options.value.some((item) => item.value === value.value);
		return (field.value !== 'addTag' && field.value !== 'port') || !!value.value.trim();
	});
	const chosenLabel = computed(() => options.value.find((item) => item.value === value.value)?.label);
	const stagedLabel = ref<string>();
	const stagedProxyVersion = ref<number>();
	const proxyVersion = computed(() =>
		field.value === 'route'
			? client.catalog.value.connections.find((item) => item.id === value.value)?.updatedAt
			: undefined,
	);
	const staleChoice = computed(
		() =>
			choice.value &&
			(chosenLabel.value !== stagedLabel.value || proxyVersion.value !== stagedProxyVersion.value),
	);
	const preview = computed(() => {
		if (props.importing) return t('batch.importPreview', { count: plan.value?.length });
		const detail = choice.value ? stagedLabel.value : value.value;
		return t('batch.editPreview', {
			field: t('batch.fields.' + field.value),
			value: detail || t('batch.clear'),
			count: items.value.length,
		});
	});
	watch(fields, (values) => {
		if (!values.some((item) => item.value === field.value)) field.value = 'addTag';
	});
	watch(field, () => (value.value = ''));
	watch([source, mode, field, value, items], () => (error.value = ''));

	async function loadFile() {
		const input = file.value;
		const current = input?.files?.[0];
		if (!input || !current || reading.value || signal.aborted) return;
		input.value = '';
		reading.value = true;
		error.value = '';
		source.value = '';
		try {
			const bytes = await current.arrayBuffer();
			if (!signal.aborted) source.value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		} catch {
			if (!signal.aborted) error.value = t('batch.invalidFile');
		} finally {
			if (!signal.aborted) reading.value = false;
		}
	}

	function prepare() {
		if (!canSubmit.value || saving.value || reading.value || signal.aborted) return;
		error.value = '';
		try {
			if (props.importing) {
				plan.value = importProfiles(source.value);
			} else if (mode.value === 'export') {
				const content = exportProfiles(items.value);
				const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
				try {
					const link = document.createElement('a');
					link.href = url;
					link.download = 'connections.json';
					link.click();
					emit('close');
				} finally {
					URL.revokeObjectURL(url);
				}
			} else if (mode.value === 'check') {
				inspected.value = true;
			} else {
				stagedLabel.value = choice.value ? chosenLabel.value : undefined;
				stagedProxyVersion.value = proxyVersion.value;
				plan.value = editProfiles(
					items.value,
					field.value,
					value.value,
					credentials.value,
					client.catalog.value.connections,
				);
			}
		} catch (cause) {
			if (cause instanceof InvalidProfile) error.value = t('batch.invalidRow', { row: cause.row });
			else if (cause instanceof Error && cause.message === 'CONNECTIONS_BATCH_INCLUDE_JUMPS')
				error.value = t('batch.includeJumps');
			else error.value = t(props.importing ? 'batch.invalidFile' : 'batch.invalid');
		}
	}

	let operation: AbortController | undefined;

	async function save() {
		if (!plan.value || saving.value || stopped.value || staleChoice.value || signal.aborted) return;
		saving.value = true;
		operation = new AbortController();
		try {
			await client.saveBatch(plan.value, props.view, AbortSignal.any([signal, operation.signal]), (index) =>
				completed.value.add(index),
			);
			if (!signal.aborted) emit('close');
		} catch (cause) {
			if (signal.aborted) return;
			stopped.value = true;
			if (!operation.signal.aborted) client.report(cause, signal);
		} finally {
			operation = undefined;
			saving.value = false;
		}
	}

	function back() {
		plan.value = undefined;
		inspected.value = false;
	}
</script>

<template>
	<UiDialog
		:open="true"
		:title="t(importing ? 'batch.import' : 'batch.title')"
		:close-label="t('close')"
		size="md"
		:close-disabled="saving"
		:close-on-interact-outside="false"
		@update:open="(open) => !open && emit('close')"
		@close-auto-focus="emit('closeAutoFocus', $event)"
	>
		<div class="connections-form connections-batch">
			<ConnectionBatchChecks v-if="inspected" :items="items" :view="view" />
			<template v-else-if="plan">
				<div v-if="stopped" role="alert" class="connections-batch__error">
					{{ t('batch.interrupted', { count: completed.size, total: plan.length }) }}
				</div>
				<div v-else-if="staleChoice && !saving" role="alert" class="connections-batch__error">
					{{ t('batch.stale') }}
				</div>
				<div v-else class="connections-batch__summary">{{ preview }}</div>
				<ul class="connections-batch__list">
					<li v-for="({ input, jumps }, index) in plan" :key="index">
						<div class="connections-batch__item">
							<strong>{{ index + 1 }} · {{ input.name }}</strong>
							<bdi dir="ltr">{{ input.type.toUpperCase() }} · {{ connectionEndpoint(input) }}</bdi>
							<span v-if="jumps">{{ t('batch.jumps', { rows: jumps.join(', ') }) }}</span>
							<span v-if="input.route?.kind === 'proxy'"
								>{{ t('route.modes.' + input.route.protocol) }} ·
								{{ connectionEndpoint(input.route) }}</span
							>
						</div>
						<span v-if="completed.has(index)">{{ t('batch.saved') }}</span>
					</li>
				</ul>
			</template>
			<template v-else-if="importing">
				<input ref="file" type="file" hidden accept=".json,application/json" @change="loadFile" />
				<UiButton appearance="soft" :loading="reading" loading-animation="spinner" @click="file?.click()">
					<template #leading><FileUp :size="16" /></template>{{ t('batch.choose') }}
				</UiButton>
				<UiField :label="t('batch.paste')" v-slot="{ id }">
					<textarea
						:id="id"
						class="connections-notes"
						v-model="source"
						rows="7"
						spellcheck="false"
						:disabled="reading"
					/>
				</UiField>
			</template>
			<template v-else>
				<UiField :label="t('batch.action')" v-slot="{ id }">
					<UiSelect :id="id" v-model="mode" :options="modes" block />
				</UiField>
				<template v-if="mode === 'edit'">
					<UiField :label="t('batch.field')" v-slot="{ id }">
						<UiSelect :id="id" v-model="field" :options="fields" block />
					</UiField>
					<UiField :label="t('batch.fields.' + field)" v-slot="{ id }">
						<UiSelect
							v-if="choice"
							:id="id"
							v-model="value"
							:options="options"
							:placeholder="t('batch.chooseValue')"
							block
						/>
						<textarea
							v-else-if="field === 'tags' || field === 'notes'"
							:id="id"
							v-model="value"
							class="connections-notes"
							rows="3"
							:maxlength="field === 'notes' ? 2000 : 820"
							:placeholder="t(field === 'tags' ? 'batch.onePerLine' : 'batch.clearHint')"
						/>
						<UiInput
							v-else-if="field === 'port'"
							:id="id"
							v-model="value"
							type="number"
							inputmode="numeric"
							min="1"
							max="65535"
						/>
						<UiInput v-else :id="id" v-model="value" :maxlength="field === 'addTag' ? 40 : 120" />
					</UiField>
				</template>
				<div v-else-if="mode === 'export'" class="connections-batch__summary">{{ t('batch.exportInfo') }}</div>
				<div v-else class="connections-batch__summary">{{ t('batch.checkInfo') }}</div>
				<div class="connections-batch__toolbar">
					<span>{{ t('batch.selected', { count: items.length, total: props.items.length }) }}</span>
					<UiButton
						appearance="soft"
						density="compact"
						@click="
							selected =
								items.length === props.items.length
									? new Set()
									: new Set(props.items.map((item) => item.id))
						"
						>{{ t(items.length === props.items.length ? 'batch.none' : 'batch.all') }}</UiButton
					>
					<UiButton
						appearance="ghost"
						density="compact"
						@click="
							selected = new Set(
								props.items.filter((item) => !selected.has(item.id)).map((item) => item.id),
							)
						"
						>{{ t('batch.invert') }}</UiButton
					>
				</div>
				<ul class="connections-batch__list">
					<li v-for="item in props.items" :key="item.id">
						<label
							><input type="checkbox" v-model="selected" :value="item.id" />
							<span class="connections-batch__item">
								<strong>{{ item.name }}</strong><bdi dir="ltr"
									>{{ item.type.toUpperCase() }} · {{ connectionEndpoint(item) }}</bdi
								>
							</span>
						</label>
					</li>
				</ul>
			</template>
			<div v-if="error" role="alert" class="connections-batch__error">{{ error }}</div>
		</div>
		<template #footer>
			<UiButton v-if="saving" @click="operation?.abort()">{{ t('batch.stop') }}</UiButton>
			<UiButton v-else-if="(plan || inspected) && !stopped" @click="back">{{ t('batch.back') }}</UiButton>
			<UiButton v-else @click="emit('close')">{{ t(stopped ? 'close' : 'cancel') }}</UiButton>
			<UiButton v-if="inspected" tone="primary" appearance="solid" @click="emit('close')">{{
				t('close')
			}}</UiButton>
			<UiButton
				v-else-if="plan && !stopped"
				tone="primary"
				appearance="solid"
				:loading="saving"
				:disabled="staleChoice"
				loading-animation="spinner"
				@click="save"
				>{{ t(importing ? 'batch.import' : 'save') }}</UiButton
			>
			<UiButton
				v-else-if="!stopped"
				tone="primary"
				appearance="solid"
				:disabled="!canSubmit || reading"
				@click="prepare"
				>{{ t(importing || mode === 'edit' ? 'batch.review' : 'batch.' + mode) }}</UiButton
			>
		</template>
	</UiDialog>
</template>
