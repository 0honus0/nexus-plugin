<script setup lang="ts">
	import { computed } from 'vue';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import type { SshRecovery } from './use-ssh-recovery';
	import type { WorkspaceI18n } from './workspace-i18n';

	const props = defineProps<{ recovery: SshRecovery; i18n: WorkspaceI18n }>();
	const { t } = props.i18n;
	const text = computed(() => {
		if (props.recovery.phase.value === 'dialing') return t('sshReconnecting');
		if (props.recovery.phase.value === 'waiting') return t('sshRetryWaiting');
		const code = props.recovery.failure.value;
		if (!code) return t('sshDisconnected');
		const key = 'errors.' + code;
		const detail = t(key);
		return detail === key ? t('errors.unknown', { code }) : detail;
	});
</script>

<template>
	<div class="workspace-reconnect-notice" @pointerdown.stop>
		<span role="status">{{ text }}</span>
		<div class="workspace-reconnect-actions">
			<UiButton v-if="recovery.canRetry.value" tone="primary" density="compact" @click="recovery.retry">
				{{ t('retrySsh') }}
			</UiButton>
			<UiButton
				v-if="recovery.phase.value === 'waiting' || recovery.phase.value === 'dialing'"
				density="compact"
				@click="recovery.cancel"
			>
				{{ t('cancel') }}
			</UiButton>
		</div>
	</div>
</template>
