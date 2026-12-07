<script setup lang="ts">
	import { computed } from 'vue';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import ServerIdentityDialog from './ServerIdentityDialog.vue';
	import type { ConnectionViewText, HostConfirmation } from './connection-view-types.js';

	const props = defineProps<{ host?: HostConfirmation; busy?: boolean; i18n: ConnectionViewText }>();
	const emit = defineEmits<{ confirm: []; cancel: [] }>();
	const { t } = props.i18n;
	const address = computed(() => {
		const endpoint = props.host?.jump ?? props.host?.address;
		return endpoint && { ...endpoint, label: t(props.host?.jump ? 'jumpHost' : 'serverAddress') };
	});
	const rows = computed(() => {
		if (!props.host) return [];
		const { fingerprint, previousFingerprint } = props.host;
		const rows = [{ label: t('fingerprint'), value: fingerprint }];
		if (previousFingerprint) rows.push({ label: t('previous'), value: previousFingerprint });
		return rows;
	});
</script>

<template>
	<ServerIdentityDialog
		:open="!!host"
		:title="t('hostTitle')"
		:address="address"
		:warning="host?.previousFingerprint ? t('hostChanged') : undefined"
		:hint="host?.jump ? t('jumpHostHint') : undefined"
		:fingerprints="rows"
		:close-label="t('close')"
		:close-disabled="busy"
		:close-on-interact-outside="false"
		@cancel="emit('cancel')"
	>
		<template #footer>
			<UiButton :disabled="busy" @click="emit('cancel')">{{ t('cancel') }}</UiButton>
			<UiButton tone="primary" appearance="solid" :loading="busy" @click="emit('confirm')">{{
				t('trust')
			}}</UiButton>
		</template>
	</ServerIdentityDialog>
</template>
