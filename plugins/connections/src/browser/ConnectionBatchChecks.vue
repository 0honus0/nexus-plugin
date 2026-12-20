<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ConnectionInputSchema, type Connection } from '../shared/connection-types.js';
	import { useConnections } from './connections-view.js';
	const props = defineProps<{ items: readonly Connection[] }>();
	const { t } = useI18n({ useScope: 'parent' });
	const client = useConnections();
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
			return { id, connection, message: t(issue ?? 'batch.valid'), failed: !!issue };
		});
	});
</script>

<template>
	<div class="connections-batch__summary">
		{{ t('batch.checked', { count: checks.length, issues: checks.filter((item) => item.failed).length }) }}
	</div>
	<ul class="connections-batch__list">
		<li v-for="{ id, connection, message, failed } in checks" :key="id">
			<div class="connections-batch__item">
				<strong>{{ connection.name }}</strong>
				<bdi dir="ltr"
					>{{ connection.type.toUpperCase() }} · {{ client.network.value?.formatEndpoint(connection) }}</bdi
				>
				<span :class="{ 'connections-batch__error': failed }">{{ message }}</span>
			</div>
		</li>
	</ul>
</template>
