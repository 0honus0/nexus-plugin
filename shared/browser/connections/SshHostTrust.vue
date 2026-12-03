<script setup lang="ts">
	import './connection-catalog.css';
	import { Fingerprint } from '@lucide/vue';
	import { UiButton, UiDialog } from 'nexus-terminal/browser/ui';
	import type { HostConfirmation } from './connection-view-types.js';
	import type { ConnectionViewText } from './connection-view-types.js';

	const props = defineProps<{ host?: HostConfirmation; busy?: boolean; i18n: ConnectionViewText }>();
	const emit = defineEmits<{ confirm: []; cancel: [] }>();
	const { t } = props.i18n;
</script>

<template>
	<UiDialog
		:open="!!host"
		:title="t(host?.previousFingerprint ? 'hostChanged' : 'hostTitle')"
		:description="t(host?.jump ? 'jumpHostHint' : 'hostHint')"
		:close-label="t('close')"
		:close-disabled="busy"
		:close-on-interact-outside="false"
		@update:open="!$event && !busy && emit('cancel')"
	>
		<div class="workspace-fingerprint">
			<template v-if="host?.jump">
				<span>{{ t('jumpHost') }}</span>
				<code>{{ host.jump.host }}:{{ host.jump.port }}</code>
			</template>
			<span class="workspace-fingerprint__label"><Fingerprint :size="18" />{{ t('fingerprint') }}</span>
			<code>{{ host?.fingerprint }}</code>
			<template v-if="host?.previousFingerprint">
				<span>{{ t('previous') }}</span>
				<code>{{ host.previousFingerprint }}</code>
			</template>
		</div>
		<template #footer>
			<UiButton :disabled="busy" @click="emit('cancel')">{{ t('cancel') }}</UiButton>
			<UiButton tone="primary" :loading="busy" @click="emit('confirm')">{{ t('trust') }}</UiButton>
		</template>
	</UiDialog>
</template>
