<script setup lang="ts">
	import { computed } from 'vue';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import ServerIdentityDialog from '../../../../shared/browser/connections/ServerIdentityDialog.vue';
	import type { IdentityRow } from '../../../../shared/browser/connections/connection-view-types.js';
	import type { DesktopCertificate } from '../shared/desktop-session.js';

	const { certificate, t } = defineProps<{
		certificate?: DesktopCertificate;
		t(key: string): string;
	}>();
	const emit = defineEmits<{ cancel: []; trust: [permanent: boolean] }>();
	const previous = computed(() => {
		if (!certificate || certificate.previousFingerprint === certificate.fingerprint) return;
		return certificate.previousFingerprint ?? undefined;
	});
	const fingerprints = computed(() => {
		if (!certificate) return [];
		const rows = [{ label: t('certificateFingerprint'), value: certificate.fingerprint }];
		if (previous.value) rows.push({ label: t('previousFingerprint'), value: previous.value });
		return rows;
	});
	const details = computed(() => {
		const rows: IdentityRow[] = [];
		if (certificate?.subject) {
			rows.push({
				label: t(
					certificate.subject === certificate.issuer ? 'certificateSubjectAndIssuer' : 'certificateSubject',
				),
				value: certificate.subject,
			});
		}
		if (certificate?.issuer && certificate.issuer !== certificate.subject) {
			rows.push({ label: t('certificateIssuer'), value: certificate.issuer });
		}
		return rows.length ? { label: t('certificateDetails'), rows } : undefined;
	});
</script>

<template>
	<ServerIdentityDialog
		:open="!!certificate"
		:title="t('certificate')"
		:close-label="t('close')"
		:address="certificate && { host: certificate.host, port: certificate.port, label: t('certificateAddress') }"
		:fingerprints="fingerprints"
		:hint="t('verifyFingerprint')"
		:warning="previous ? t('certificateChanged') : undefined"
		:details="details"
		@cancel="emit('cancel')"
	>
		<template #footer>
			<UiButton @click="emit('cancel')">{{ t('cancel') }}</UiButton>
			<UiButton tone="warning" @click="emit('trust', true)">{{ t('acceptPermanently') }}</UiButton>
			<UiButton tone="primary" appearance="solid" @click="emit('trust', false)">{{ t('accept') }}</UiButton>
		</template>
	</ServerIdentityDialog>
</template>
