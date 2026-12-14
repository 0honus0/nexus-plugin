<script setup lang="ts">
	import { computed } from 'vue';
	import { RotateCw, Unplug } from '@lucide/vue';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import type { SshRecovery } from './use-ssh-recovery';
	import type { SessionTransport } from './use-session-transport';
	import type { WorkspaceI18n } from './workspace-i18n';

	const props = defineProps<{ recovery: SshRecovery; transport: SessionTransport; i18n: WorkspaceI18n }>();
	const { t } = props.i18n;
	const detached = computed(() => !props.transport.attached.value);
	const dialing = computed(() => props.recovery.phase.value === 'dialing');
	const waiting = computed(() => props.recovery.phase.value === 'waiting' || dialing.value);
	const detail = computed(() => {
		const code = props.recovery.failure.value;
		if (detached.value || waiting.value || !code) return;
		const key = 'errors.' + code;
		const translated = t(key);
		return translated === key ? t('errors.unknown', { code }) : translated;
	});
</script>

<template>
	<div class="workspace-reconnect-notice" @pointerdown.stop>
		<div class="workspace-disconnect-reason" role="status">
			<Unplug :size="16" aria-hidden="true" />
			<div>
				{{ t(detached ? 'disconnected' : 'sshDisconnected') }}
				<div v-if="detail">{{ detail }}</div>
			</div>
		</div>
		<div class="workspace-reconnect-actions">
			<UiButton v-if="detached" tone="primary" @click="transport.recover">
				<RotateCw :size="15" />{{ t('resume') }}
			</UiButton>
			<template v-else>
				<UiButton v-if="waiting" @click="recovery.cancel">{{ t('cancel') }}</UiButton>
				<UiButton
					tone="primary"
					:disabled="!recovery.canRetry.value"
					:loading="dialing"
					:title="dialing ? t('sshReconnecting') : waiting ? t('sshRetryWaiting') : t('retrySsh')"
					@click="recovery.retry"
				>
					<template #leading><RotateCw :size="15" /></template>
					{{ t('retrySsh') }}
				</UiButton>
			</template>
		</div>
	</div>
</template>

<style scoped>
	.workspace-reconnect-notice {
		position: absolute;
		z-index: 5;
		inset: auto 8px 8px;
		box-sizing: border-box;
		max-width: 640px;
		max-height: calc(100% - 16px);
		overflow: auto;
		margin-inline: auto;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		padding: 12px;
		border: 1px solid var(--ui-border);
		border-radius: 14px;
		background: var(--ui-surface);
		box-shadow: 0 4px 16px #0002;
		color: var(--ui-text);
		font-size: 14px;
		line-height: 1.45;
	}
	.workspace-disconnect-reason {
		display: grid;
		grid-template-columns: 16px 1fr;
		gap: 8px;
		flex: 1 1 220px;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.workspace-disconnect-reason > svg {
		margin-top: 2px;
		color: var(--ui-warning, var(--ui-primary));
	}
	.workspace-reconnect-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		margin-inline-start: auto;
	}
</style>
