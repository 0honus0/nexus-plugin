<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { Download, History, Pause, Pencil, Play, Search, X } from '@lucide/vue';
	import { UiButton, UiCard, UiInput } from 'nexus-terminal/browser/ui';
	import type { SessionInfo } from '../shared/workspace-types';
	import type { WorkspaceI18n } from './workspace-i18n';

	const props = defineProps<{
		sessions: SessionInfo[];
		owned: ReadonlySet<string>;
		i18n: WorkspaceI18n;
	}>();
	const emit = defineEmits<{
		resume: [session: SessionInfo];
		close: [id: string];
		rename: [session: SessionInfo];
		history: [session: SessionInfo];
		export: [session: SessionInfo];
	}>();
	const { t } = props.i18n;
	const search = ref('');

	function address({ endpoint: { host, port } }: SessionInfo) {
		return (host.includes(':') ? '[' + host + ']' : host) + ':' + port;
	}

	const matching = computed(() => {
		const query = search.value.trim().toLocaleLowerCase();
		return props.sessions.filter((session) =>
			[session.name, address(session)].some((text) => text.toLocaleLowerCase().includes(query)),
		);
	});

	function canResume(session: SessionInfo) {
		return session.terminal === 'running' && (session.state === 'suspended' || props.owned.has(session.id));
	}

	function stateLabel(session: SessionInfo) {
		if (session.terminal !== 'running') return t('suspendedSession.lost');
		if (session.state === 'suspended') return t('suspendedSshSession');
		return t('suspendedSession.' + session.state);
	}
</script>

<template>
	<div class="workspace-suspended-list">
		<UiInput
			v-if="sessions.length"
			v-model="search"
			:placeholder="t('suspendedSession.search')"
			:aria-label="t('suspendedSession.search')"
		>
			<template #leading><Search :size="16" /></template>
		</UiInput>
		<p v-if="!sessions.length" role="status">{{ t('suspendedSession.empty') }}</p>
		<p v-else-if="!matching.length" role="status">{{ t('suspendedSession.noResults') }}</p>
		<UiCard
			v-for="session in matching"
			:key="session.id"
			:title="session.name"
			:description="address(session)"
			class="workspace-suspended-card"
			:tone="session.terminal === 'lost' ? 'danger' : 'warning'"
			:disabled="!canResume(session)"
			:action-label="
				t(session.state === 'suspended' ? 'resume' : 'suspendedSession.openSession') + ' · ' + session.name
			"
			@select="emit('resume', session)"
		>
			<template #icon
				><component :is="canResume(session) ? Play : Pause" :size="15" aria-hidden="true"
			/></template>
			<template #tags
				><span class="workspace-suspended-state">{{ stateLabel(session) }}</span></template
			>
			<template #actions>
				<UiButton
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="t('suspendedSession.rename') + ' · ' + session.name"
					:title="t('suspendedSession.rename')"
					@click="emit('rename', session)"
					><Pencil :size="15"
				/></UiButton>
				<UiButton
					v-if="session.outputLogId"
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="t('suspendedSession.history') + ' · ' + session.name"
					:title="t('suspendedSession.history')"
					@click="emit('history', session)"
					><History :size="15"
				/></UiButton>
				<UiButton
					v-if="session.outputLogId"
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="t('suspendedSession.export') + ' · ' + session.name"
					:title="t('suspendedSession.export')"
					@click="emit('export', session)"
					><Download :size="15"
				/></UiButton>
				<UiButton
					v-if="session.state === 'suspended' && !owned.has(session.id)"
					appearance="ghost"
					density="compact"
					icon-only
					:aria-label="
						t(session.terminal === 'lost' ? 'suspendedSession.removeRecord' : 'closeSession') +
						' · ' +
						session.name
					"
					:title="t(session.terminal === 'lost' ? 'suspendedSession.removeRecord' : 'closeSession')"
					@click="emit('close', session.id)"
					><X :size="15"
				/></UiButton>
			</template>
		</UiCard>
	</div>
</template>

<style scoped>
	.workspace-suspended-list {
		display: grid;
		gap: 6px;
		min-inline-size: 0;
		container-type: inline-size;
	}
	.workspace-suspended-list > p {
		margin: 4px 0;
		color: var(--ui-muted);
	}
	.workspace-suspended-card :deep([data-ui-part='card-main']:disabled) {
		opacity: 1;
	}
	.workspace-suspended-card :deep([data-ui-part='card-actions']) {
		display: flex;
		flex-wrap: nowrap;
		gap: 2px;
	}
	@container (max-width: 270px) {
		.workspace-suspended-card {
			flex-wrap: wrap;
			gap: 2px;
		}
		.workspace-suspended-card :deep([data-ui-part='card-main']) {
			flex-basis: 100%;
			padding-block: 7px 2px;
		}
		.workspace-suspended-card :deep([data-ui-part='card-side']) {
			margin-inline: auto;
		}
	}
</style>
