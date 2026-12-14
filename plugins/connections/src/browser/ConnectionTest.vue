<script setup lang="ts">
	import { PluginHttpError, type PluginWindowApi } from 'nexus-terminal/browser';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import { computed, onMounted, onScopeDispose, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import ServerIdentityDialog from '../../../../shared/browser/connections/ServerIdentityDialog.vue';
	import type { ConnectionTestInput } from '../shared/connection-http-types.js';
	import type { ConnectionTestIssue, ConnectionTestResult } from '../shared/ssh-route-types.js';
	import { useConnections } from './connections-view.js';

	const props = defineProps<{ request: ConnectionTestInput; view: PluginWindowApi }>();
	const emit = defineEmits<{ close: []; result: [result: ConnectionTestResult] }>();
	const client = useConnections();
	const { t } = useI18n({ useScope: 'parent' });
	const controller = new AbortController();
	const signal = AbortSignal.any([props.view.signal, controller.signal]);
	const working = ref(false);
	const issue = ref<ConnectionTestIssue>();
	const accepting = ref<'once' | 'remember'>();
	const authorized = { ...props.request.jumpHostFingerprints };
	const remembered = new Set(props.request.rememberJumpHosts);
	let targetFingerprint = props.request.targetFingerprint;
	const address = computed(() => {
		const current = issue.value;
		if (!current?.host || !current.port) return;
		return {
			label: t(current.stage === 'target' ? 'test.serverAddress' : 'test.stages.' + current.stage),
			host: current.host,
			port: current.port,
		};
	});
	const fingerprints = computed(() => {
		const current = issue.value;
		if (!current?.fingerprint) return [];
		const rows = [{ label: t('test.presentedKey'), value: current.fingerprint }];
		if (current.previousFingerprint)
			rows.push({ label: t('test.previousKey'), value: current.previousFingerprint });
		return rows;
	});

	async function run() {
		if (signal.aborted || working.value) return;
		working.value = true;
		try {
			const result = await client.testConnection(
				{
					...props.request,
					targetFingerprint,
					jumpHostFingerprints: authorized,
					rememberJumpHosts: [...remembered],
				},
				{ signal },
			);
			if (signal.aborted) return;
			if (!result.ok && result.issue.fingerprint) {
				issue.value = result.issue;
				return;
			}
			emit('result', result);
			client.reportTest(props.request.connection, result, signal);
			emit('close');
		} catch (cause) {
			if (signal.aborted) return;
			const code = cause instanceof PluginHttpError ? cause.code : 'CONNECTIONS_OPERATION_FAILED';
			const result = { ok: false, issue: { stage: 'route', code } } as const;
			emit('result', result);
			client.reportTest(props.request.connection, result, signal);
			emit('close');
		} finally {
			if (!signal.aborted) working.value = false;
		}
	}

	function accept(remember = false) {
		const current = issue.value;
		if (!current?.fingerprint || working.value) return;
		accepting.value = remember ? 'remember' : 'once';
		if (current.stage === 'jump' && current.connectionId) {
			authorized[current.connectionId] = current.fingerprint;
			if (remember) remembered.add(current.connectionId);
			else remembered.delete(current.connectionId);
		} else targetFingerprint = current.fingerprint;
		void run();
	}

	function cancel() {
		controller.abort();
		emit('close');
	}

	onMounted(run);
	onScopeDispose(() => controller.abort());
</script>

<template>
	<ServerIdentityDialog
		v-if="issue"
		:open="true"
		:title="t('test.keyUnknown')"
		:address="address"
		:fingerprints="fingerprints"
		:warning="issue.previousFingerprint ? t('test.keyChanged') : undefined"
		:hint="!address && issue.stage !== 'target' ? t('test.stages.' + issue.stage) : undefined"
		:aria-busy="working || undefined"
		:close-label="t('close')"
		:close-on-interact-outside="false"
		@cancel="cancel"
	>
		<template #footer>
			<UiButton @click="cancel">{{ t('cancel') }}</UiButton>
			<UiButton
				:disabled="working"
				:loading="working && accepting === 'once'"
				:tone="issue.stage === 'jump' ? 'neutral' : 'primary'"
				:appearance="issue.stage === 'jump' ? 'soft' : 'solid'"
				@click="accept()"
				>{{ t('test.trustOnce') }}</UiButton
			>
			<UiButton
				v-if="issue.stage === 'jump'"
				tone="primary"
				appearance="solid"
				:disabled="working"
				:loading="working && accepting === 'remember'"
				@click="accept(true)"
				>{{ t('test.rememberJump') }}</UiButton
			>
		</template>
	</ServerIdentityDialog>
</template>
