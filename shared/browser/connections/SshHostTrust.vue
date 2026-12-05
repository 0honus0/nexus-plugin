<script setup lang="ts">
	import { computed } from 'vue';
	import { UiButton, UiDialog } from 'nexus-terminal/browser/ui';
	import FingerprintRows from './FingerprintRows.vue';
	import type { ConnectionViewText, HostConfirmation } from './connection-view-types.js';

	const props = defineProps<{ host?: HostConfirmation; busy?: boolean; i18n: ConnectionViewText }>();
	const emit = defineEmits<{ confirm: []; cancel: [] }>();
	const { t } = props.i18n;
	const rows = computed(() => {
		if (!props.host) return [];
		const { fingerprint, previousFingerprint } = props.host;
		const rows = [{ label: t('fingerprint'), value: fingerprint }];
		if (previousFingerprint) rows.push({ label: t('previous'), value: previousFingerprint });
		return rows;
	});
</script>

<template>
	<UiDialog
		:open="!!host"
		class="fingerprint-dialog"
		:title="t(host?.previousFingerprint ? 'hostChanged' : 'hostTitle')"
		:description="host?.jump ? t('jumpHostHint') : undefined"
		:close-label="t('close')"
		:close-disabled="busy"
		:close-on-interact-outside="false"
		@update:open="!$event && !busy && emit('cancel')"
	>
		<p v-if="host?.jump" class="ssh-host-trust__jump" data-ui-selection="text">
			{{ t('jumpHost') }} · {{ host.jump.host }}:{{ host.jump.port }}
		</p>
		<FingerprintRows :rows="rows" />
		<template #footer>
			<UiButton :disabled="busy" @click="emit('cancel')">{{ t('cancel') }}</UiButton>
			<UiButton tone="primary" appearance="solid" :loading="busy" @click="emit('confirm')">{{
				t('trust')
			}}</UiButton>
		</template>
	</UiDialog>
</template>

<style scoped>
	.ssh-host-trust__jump {
		margin: 0 0 10px;
		color: var(--ui-muted);
		font-size: 13px;
		overflow-wrap: anywhere;
	}
</style>
