<script setup lang="ts">
	import { ref, watch } from 'vue';
	import { UiButton, UiDialog } from 'nexus-terminal/browser/ui';
	import { DesktopClipboardError, type DesktopClipboard } from './adapters/desktop-clipboard';

	const props = defineProps<{
		clipboard?: DesktopClipboard;
		remoteText: string | null;
		sendText(text: string): void;
		t(key: string): string;
	}>();
	const emit = defineEmits<{ closeAutoFocus: [event: Event] }>();
	const open = defineModel<boolean>('open', { default: false });
	const localText = ref('');
	const busy = ref(false);
	const status = ref('');
	let operation = 0;

	watch(
		[open, () => props.clipboard],
		() => {
			operation++;
			localText.value = '';
			status.value = '';
			busy.value = false;
		},
		{ flush: 'sync' },
	);

	async function perform(action: 'read' | 'send' | 'copy'): Promise<void> {
		const clipboard = props.clipboard;
		if (!clipboard || busy.value) return;
		const current = ++operation;
		busy.value = true;
		status.value = '';
		try {
			if (action === 'read') {
				const value = await clipboard.readSystem();
				if (operation === current) localText.value = value;
			} else if (action === 'send') {
				await clipboard.paste(localText.value);
				if (operation === current) status.value = 'sent';
			} else if (props.remoteText !== null) {
				await clipboard.copyToSystem(props.remoteText);
				if (operation === current) status.value = 'copied';
			}
		} catch (cause) {
			if (operation !== current) return;
			status.value = cause instanceof DesktopClipboardError ? cause.reason : `${action}Failed`;
		} finally {
			if (operation === current) busy.value = false;
		}
	}

	function typeText(): void {
		try {
			props.sendText(localText.value);
			open.value = false;
		} catch {
			status.value = 'typingFailed';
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
					<textarea v-model="localText" rows="4" :disabled="busy" autocomplete="off" :spellcheck="false" />
				</label>
				<div class="remote-desktop-text-clipboard__actions">
					<UiButton :disabled="busy || !clipboard" @click="perform('read')">{{
						t('clipboard.read')
					}}</UiButton>
					<UiButton tone="primary" :disabled="busy || !clipboard" @click="perform('send')">{{
						t('clipboard.send')
					}}</UiButton>
					<UiButton :disabled="busy || !localText" @click="typeText">{{ t('pasteText') }}</UiButton>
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
					<UiButton :disabled="busy || remoteText === null" @click="perform('copy')">{{
						t('clipboard.copy')
					}}</UiButton>
				</div>
			</div>
		</div>
		<p v-if="status" class="remote-desktop-text-clipboard__status" role="status">{{ t('clipboard.' + status) }}</p>
	</UiDialog>
</template>
