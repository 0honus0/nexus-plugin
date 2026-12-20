<script setup lang="ts">
	import { computed } from 'vue';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import ServerIdentityDialog from './ServerIdentityDialog.vue';
	import type { WorkspaceI18n } from '../workspace-i18n.js';
	import type { HostIdentity } from '../use-workspace-sessions.js';

	const props = defineProps<{ testing?: boolean; host?: HostIdentity; busy?: boolean; i18n: WorkspaceI18n }>();
	const emit = defineEmits<{ confirm: [remember?: boolean]; cancel: [] }>();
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
		:hint="!testing && host?.jump ? t('jumpHostHint') : undefined"
		:fingerprints="rows"
		:close-label="t('close')"
		:close-disabled="busy"
		@cancel="emit('cancel')"
	>
		<template #footer>
			<UiButton :disabled="busy" @click="emit('cancel')">{{ t('cancel') }}</UiButton>
			<template v-if="testing">
				<UiButton :disabled="busy" @click="emit('confirm', false)">{{ t('testOnce') }}</UiButton>
				<UiButton tone="primary" appearance="solid" :disabled="busy" @click="emit('confirm', true)">{{
					t('rememberHost')
				}}</UiButton>
			</template>
			<UiButton v-else tone="primary" appearance="solid" :loading="busy" @click="emit('confirm')">{{
				t('trust')
			}}</UiButton>
		</template>
	</ServerIdentityDialog>
</template>
