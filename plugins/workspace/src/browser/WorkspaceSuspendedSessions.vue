<script setup lang="ts">
	import { useWorkspaceServices } from './workspace-services.js';
	import { computed, ref } from 'vue';
	import { Download, History, Pause, Pencil, Play, Search, X } from '@lucide/vue';
	import { UiButton, UiInput } from 'nexus-terminal/browser/ui';
	import type { SessionInfo } from '../shared/workspace-types';
	import { suspendedActions, type SuspendedSessionRow } from './suspended-session-rows';
	import type { WorkspaceI18n } from './workspace-i18n';

	const UiCard = useWorkspaceServices().ui.getUiCard();
	const props = defineProps<{
		rows: SuspendedSessionRow[];
		owned: ReadonlySet<string>;
		i18n: WorkspaceI18n;
	}>();
	const emit = defineEmits<{
		resume: [session: SessionInfo];
		close: [id: string, actionName: string];
		rename: [session: SessionInfo];
		history: [session: SessionInfo];
		export: [session: SessionInfo];
	}>();
	const { t } = props.i18n;
	const search = ref('');

	const matching = computed(() => {
		const query = search.value.trim().toLocaleLowerCase();
		return props.rows
			.filter(({ session, address }) =>
				[session.name, address].some((text) => text.toLocaleLowerCase().includes(query)),
			)
			.map((row) => ({ ...row, actions: suspendedActions(row.session, props.owned.has(row.session.id)) }));
	});
</script>

<template>
	<div class="workspace-suspended-list">
		<UiInput
			v-if="rows.length"
			v-model="search"
			:placeholder="t('suspendedSession.search')"
			:aria-label="t('suspendedSession.search')"
		>
			<template #leading><Search :size="16" /></template>
		</UiInput>
		<p v-if="!rows.length" role="status">{{ t('suspendedSession.empty') }}</p>
		<p v-else-if="!matching.length" role="status">{{ t('suspendedSession.noResults') }}</p>
		<UiCard
			v-for="{ session, address, ordinal, actionName, actions } in matching"
			:key="session.id"
			:title="session.name"
			:description="address"
			class="workspace-suspended-card"
			:data-session-state="actions.state"
			:tone="actions.lost ? 'danger' : 'primary'"
			:disabled="!actions.canResume"
			:action-label="t(actions.openLabel) + ' · ' + actionName"
			@select="emit('resume', session)"
		>
			<template #icon
				><component :is="actions.canResume ? Play : Pause" :size="15" aria-hidden="true"
			/></template>
			<template v-if="ordinal" #title-end>· {{ ordinal }}</template>
			<template #tags>
				<span class="workspace-suspended-state" :data-lost="actions.lost || undefined">
					<i aria-hidden="true" />{{ t(actions.label) }}
				</span>
			</template>
			<template #actions>
				<UiButton
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="t('suspendedSession.rename') + ' · ' + actionName"
					:title="t('suspendedSession.rename')"
					@click="emit('rename', session)"
					><Pencil :size="15"
				/></UiButton>
				<UiButton
					v-if="session.outputLogId"
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="t('suspendedSession.history') + ' · ' + actionName"
					:title="t('suspendedSession.history')"
					@click="emit('history', session)"
					><History :size="15"
				/></UiButton>
				<UiButton
					v-if="session.outputLogId"
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="t('suspendedSession.export') + ' · ' + actionName"
					:title="t('suspendedSession.export')"
					@click="emit('export', session)"
					><Download :size="15"
				/></UiButton>
				<UiButton
					v-if="actions.canClose"
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="t(actions.closeLabel) + ' · ' + actionName"
					:title="t(actions.closeLabel)"
					@click="emit('close', session.id, actionName)"
					><X :size="15"
				/></UiButton>
			</template>
		</UiCard>
	</div>
</template>

<style scoped>
	.workspace-suspended-list {
		display: grid;
		gap: 8px;
		min-inline-size: 0;
		container-type: inline-size;
	}
	.workspace-suspended-list > :deep([data-ui='input']) {
		--ui-control-radius: 999px;
		--ui-input-radius: 999px;
		grid-column: 1 / -1;
		margin-bottom: 4px;
		background: light-dark(rgb(255 255 255 / 80%), rgb(32 29 46 / 74%));
		border-color: color-mix(in srgb, var(--ui-primary) 14%, var(--ui-border));
	}
	.workspace-suspended-list > p {
		margin: 4px 0;
		color: var(--ui-muted);
	}
	.workspace-suspended-card :deep([data-ui-part='card-main']:disabled) {
		opacity: 1;
	}
	.workspace-suspended-card :deep([data-ui-part='card-actions']) {
		--ui-button-radius: 999px;
		display: flex;
		flex-wrap: nowrap;
		gap: 3px;
	}
	@container (max-width: 270px) {
		.workspace-suspended-card {
			flex-wrap: wrap;
			gap: 2px;
		}
		.workspace-suspended-card :deep([data-ui-part='card-main']) {
			flex-basis: 100%;
			padding-block: 9px 4px;
		}
		.workspace-suspended-card :deep([data-ui-part='card-side']) {
			margin-inline: auto;
		}
	}
</style>
