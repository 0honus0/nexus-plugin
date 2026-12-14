<script setup lang="ts">
	import { onScopeDispose, ref, watch } from 'vue';
	import { UiButton, UiDialog } from 'nexus-terminal/browser/ui';
	import { DesktopClipboardError, type DesktopClipboard } from './adapters/desktop-clipboard';

	const props = defineProps<{
		clipboard?: DesktopClipboard;
		remoteText: string | null;
		sendText(text: string): void;
		t(key: string): string;
	}>();
	const emit = defineEmits<{ closeAutoFocus: [event: Event]; report: [code: string, level?: 'warn' | 'info'] }>();
	const open = defineModel<boolean>('open', { default: false });
	const localText = ref('');
	const busy = ref<'read' | 'send' | 'copy'>();
	const actionErrors = {
		read: 'DESKTOP_CLIPBOARD_READ_FAILED',
		send: 'DESKTOP_CLIPBOARD_SEND_FAILED',
		copy: 'DESKTOP_CLIPBOARD_COPY_FAILED',
	} as const;
	const clipboardErrors = {
		encoding: 'DESKTOP_CLIPBOARD_ENCODING',
		busy: 'DESKTOP_CLIPBOARD_BUSY',
		'too-large': 'DESKTOP_CLIPBOARD_TOO_LARGE',
	} as const;
	let operation = 0;
	onScopeDispose(() => {
		operation++;
	});

	watch(
		[open, () => props.clipboard],
		() => {
			operation++;
			localText.value = '';
			busy.value = undefined;
		},
		{ flush: 'sync' },
	);

	async function perform(action: 'read' | 'send' | 'copy'): Promise<void> {
		const clipboard = props.clipboard;
		if (!clipboard || busy.value) return;
		const current = ++operation;
		busy.value = action;
		try {
			if (action === 'read') {
				const value = await clipboard.readSystem();
				if (operation === current) localText.value = value;
			} else if (action === 'send') {
				await clipboard.paste(localText.value);
				if (operation === current) emit('report', 'DESKTOP_CLIPBOARD_SENT', 'info');
			} else if (props.remoteText !== null) {
				await clipboard.copyToSystem(props.remoteText);
				if (operation === current) emit('report', 'DESKTOP_CLIPBOARD_COPIED', 'info');
			}
		} catch (cause) {
			if (operation !== current) return;
			emit(
				'report',
				cause instanceof DesktopClipboardError ? clipboardErrors[cause.reason] : actionErrors[action],
			);
		} finally {
			if (operation === current) busy.value = undefined;
		}
	}

	function typeText(): void {
		try {
			props.sendText(localText.value);
			open.value = false;
		} catch {
			emit('report', 'DESKTOP_CLIPBOARD_TYPING_FAILED');
		}
	}
</script>

<template>
	<UiDialog
		v-model:open="open"
		size="lg"
		:title="t('clipboard.title')"
		:description="t('clipboard.description')"
		:close-label="t('cancel')"
		@close-auto-focus="emit('closeAutoFocus', $event)"
	>
		<div class="remote-desktop-text-clipboard">
			<div>
				<label>
					{{ t('clipboard.local') }}
					<textarea v-model="localText" rows="4" :disabled="!!busy" autocomplete="off" :spellcheck="false" />
				</label>
				<div class="remote-desktop-text-clipboard__actions">
					<UiButton :loading="busy === 'read'" :disabled="!!busy || !clipboard" @click="perform('read')">{{
						t('clipboard.read')
					}}</UiButton>
					<UiButton
						tone="primary"
						:loading="busy === 'send'"
						:disabled="!!busy || !clipboard"
						@click="perform('send')"
						>{{ t('clipboard.send') }}</UiButton
					>
					<UiButton :disabled="!!busy || !localText" @click="typeText">{{ t('pasteText') }}</UiButton>
				</div>
			</div>
			<div>
				<label>
					{{ t('clipboard.remote') }}
					<textarea
						:value="remoteText ?? ''"
						:placeholder="t('clipboard.waiting')"
						rows="4"
						readonly
						:spellcheck="false"
					/>
				</label>
				<div class="remote-desktop-text-clipboard__actions">
					<UiButton
						:loading="busy === 'copy'"
						:disabled="!!busy || !clipboard || remoteText === null"
						@click="perform('copy')"
						>{{ t('clipboard.copy') }}</UiButton
					>
				</div>
			</div>
		</div>
	</UiDialog>
</template>
