<script setup lang="ts">
	import { UiButton, UiDialog } from 'nexus-terminal/browser/ui';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import { computed, onMounted, onScopeDispose, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { ConnectionTestInput } from '../shared/connection-http-types.js';
	import type { ConnectionTestResult } from '../shared/ssh-route-types.js';
	import { connectionEndpoint } from './connection-presentation.js';
	import { useConnections } from './connections-view.js';

	const props = defineProps<{ request: ConnectionTestInput; view: PluginWindowApi }>();
	const emit = defineEmits<{ close: [] }>();
	const client = useConnections();
	const { t, te } = useI18n({ useScope: 'parent' });
	const controller = new AbortController();
	const signal = AbortSignal.any([props.view.signal, controller.signal]);
	const working = ref(false);
	const result = ref<ConnectionTestResult>();
	const authorized: Record<string, string> = {};
	const remembered = new Set<string>();
	let targetFingerprint: string | undefined;
	const issue = computed(() => (result.value?.ok === false ? result.value.issue : undefined));
	const endpoint = computed(() =>
		issue.value?.host && issue.value.port
			? connectionEndpoint({ host: issue.value.host, port: issue.value.port })
			: undefined,
	);

	async function run() {
		if (signal.aborted || working.value) return;
		working.value = true;
		result.value = undefined;
		try {
			const value = await client.testConnection(
				{
					...props.request,
					targetFingerprint,
					jumpHostFingerprints: authorized,
					rememberJumpHosts: [...remembered],
				},
				{ view: props.view, signal },
			);
			if (!signal.aborted) result.value = value;
		} catch (cause) {
			client.report(cause, signal);
			if (!signal.aborted)
				result.value = { ok: false, issue: { stage: 'route', code: 'CONNECTIONS_OPERATION_FAILED' } };
		} finally {
			working.value = false;
		}
	}

	function accept(remember = false) {
		const current = issue.value;
		if (!current?.fingerprint) return;
		if (current.stage === 'jump' && current.connectionId) {
			authorized[current.connectionId] = current.fingerprint;
			if (remember) remembered.add(current.connectionId);
			else remembered.delete(current.connectionId);
		} else targetFingerprint = current.fingerprint;
		void run();
	}

	onMounted(run);
	onScopeDispose(() => controller.abort());
</script>

<template>
	<UiDialog
		:open="true"
		class="connections-test-dialog"
		:title="t('test.title')"
		:description="request.connection.name"
		:close-label="t('close')"
		size="sm"
		:close-on-interact-outside="false"
		@update:open="(open) => !open && emit('close')"
	>
		<div class="connections-test-result" aria-live="polite">
			<p v-if="working" role="status">{{ t('test.running') }}</p>
			<p v-else-if="result?.ok" role="status">{{ t('test.success', { ms: result.durationMs }) }}</p>
			<template v-else-if="issue">
				<p>
					{{ t('test.stages.' + issue.stage) }}<template v-if="endpoint"> · {{ endpoint }}</template>
				</p>
				<template v-if="issue.fingerprint">
					<p>{{ t(issue.previousFingerprint ? 'test.keyChanged' : 'test.keyUnknown') }}</p>
					<dl>
						<template v-if="issue.previousFingerprint">
							<dt>{{ t('test.previousKey') }}</dt>
							<dd>{{ issue.previousFingerprint }}</dd>
						</template>
						<dt>{{ t('test.presentedKey') }}</dt>
						<dd>{{ issue.fingerprint }}</dd>
					</dl>
				</template>
				<p v-else>
					{{
						te('test.errors.' + issue.code)
							? t('test.errors.' + issue.code)
							: t('test.error', { code: issue.code })
					}}
				</p>
			</template>
		</div>
		<template #footer>
			<UiButton @click="emit('close')">{{ working || issue?.fingerprint ? t('cancel') : t('close') }}</UiButton>
			<template v-if="issue?.fingerprint">
				<UiButton @click="accept()">{{ t('test.trustOnce') }}</UiButton>
				<UiButton v-if="issue.stage === 'jump'" tone="primary" @click="accept(true)">{{
					t('test.rememberJump')
				}}</UiButton>
			</template>
			<UiButton v-else-if="issue" tone="primary" @click="run">{{ t('test.retry') }}</UiButton>
		</template>
	</UiDialog>
</template>
