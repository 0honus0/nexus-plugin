<script setup lang="ts">
	import { onScopeDispose } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { UiLoadingTiles } from 'nexus-terminal/browser/ui';
	import { WorkspaceI18n } from './workspace-i18n';
	const { locale } = useI18n({ useScope: 'global' });
	const i18n = new WorkspaceI18n(locale);
	onScopeDispose(i18n.dispose);
</script>

<template>
	<div class="workspace-loading">
		<UiLoadingTiles role="status" :aria-label="i18n.t('loadingWorkspace')" />
	</div>
</template>

<style scoped>
	.workspace-loading {
		display: grid;
		flex: 1;
		min-height: 100%;
		place-items: center;
		padding: 24px;
	}
</style>
