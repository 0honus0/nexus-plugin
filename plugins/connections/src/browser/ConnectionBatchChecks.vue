<script setup lang="ts">
	import { Activity } from '@lucide/vue';
	import { computed, ref, shallowReactive, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import { ConnectionInputSchema, type Connection } from '../shared/connection-types.js';
	import type { ConnectionTestInput } from '../shared/connection-http-types.js';
	import type { ConnectionTestResult } from '../shared/ssh-route-types.js';
	import { connectionEndpoint } from './connection-presentation.js';
	import { useConnections } from './connections-view.js';
	import ConnectionTest from './ConnectionTest.vue';

	const props = defineProps<{ items: readonly Connection[]; view: PluginWindowApi }>();
	const { t, te } = useI18n({ useScope: 'parent' });
	const client = useConnections();
	const active = ref<ConnectionTestInput>();
	const results = shallowReactive(new Map<string, ConnectionTestResult>());

	const checks = computed(() => {
		const catalog = new Map(client.service.catalog.value.connections.map((item) => [item.id, item]));
		return props.items.map(({ id, createdAt: _createdAt, updatedAt, ...connection }) => {
			const latest = catalog.get(id);
			const issue =
				!latest || latest.updatedAt !== updatedAt
					? 'batch.stale'
					: !ConnectionInputSchema.safeParse(connection).success
						? 'batch.invalid'
						: latest.credentialTarget
							? 'batch.repair'
							: !client.credentials.value?.loaded.value
								? 'batch.unconfirmed'
								: undefined;
			const result = results.get(id);
			let message = t(issue ?? 'batch.valid');
			if (!issue && result) {
				const key = !result.ok ? 'test.errors.' + result.issue.code : '';
				message = result.ok
					? t(connection.type === 'ssh' ? 'batch.connected' : 'batch.reachable', { ms: result.durationMs })
					: t(te(key) ? key : 'batch.failed');
			}
			return { id, connection, message, issue, failed: !!issue || result?.ok === false };
		});
	});

	watch(checks, (current) => {
		if (active.value && current.some((item) => item.id === active.value?.connectionId && item.issue))
			active.value = undefined;
	});
</script>

<template>
	<div class="connections-batch__summary">
		{{ t('batch.checked', { count: checks.length, issues: checks.filter((item) => item.failed).length }) }}
	</div>
	<ul class="connections-batch__list">
		<li v-for="{ id, connection, message, issue, failed } in checks" :key="id">
			<div class="connections-batch__item">
				<strong>{{ connection.name }}</strong>
				<bdi dir="ltr">{{ connection.type.toUpperCase() }} · {{ connectionEndpoint(connection) }}</bdi>
				<span :class="{ 'connections-batch__error': failed }">{{ message }}</span>
			</div>
			<UiButton
				icon-only
				appearance="soft"
				:title="t('test.title')"
				:aria-label="t('test.title') + ' · ' + connection.name + ' · ' + connectionEndpoint(connection)"
				:disabled="!!issue || !!active"
				:loading="active?.connectionId === id"
				loading-animation="spinner"
				@click="active = { connection, connectionId: id }"
			>
				<Activity :size="16" aria-hidden="true" />
			</UiButton>
		</li>
	</ul>
	<ConnectionTest
		v-if="active"
		:request="active"
		:view="view"
		@result="
			(result) => {
				if (active?.connectionId) results.set(active.connectionId, result);
			}
		"
		@close="active = undefined"
	/>
</template>
