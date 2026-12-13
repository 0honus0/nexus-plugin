<script setup lang="ts">
	import { UiLoadingTiles } from 'nexus-terminal/browser/ui';
	import { useWorkspaceI18n } from './workspace-i18n';

	const i18n = useWorkspaceI18n();
</script>

<template>
	<div class="workspace-loading">
		<UiLoadingTiles :label="i18n.t('loadingWorkspace')" />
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
