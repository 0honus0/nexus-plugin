<script setup lang="ts">
	import { computed, nextTick, onMounted, onScopeDispose, ref } from 'vue';
	import { UiButton, UiDialog } from 'nexus-terminal/browser/ui';
	import type { PluginContextApi } from 'nexus-terminal/browser';
	import type { WorkspaceI18n } from './workspace-i18n';
	import { SessionHistoryPageSchema } from '../shared/workspace-types';
	import { WorkspaceClient } from './workspace-client';

	const props = defineProps<{
		id: string;
		logId: string;
		name: string;
		ctx: PluginContextApi;
		signal: AbortSignal;
		i18n: WorkspaceI18n;
	}>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = props.i18n;
	const controller = new AbortController();
	const signal = AbortSignal.any([props.signal, props.ctx.signal, controller.signal]);
	const client = new WorkspaceClient(props.ctx, signal);
	const scroller = ref<HTMLElement>();
	const pages = ref<string[]>([]);
	const text = computed(() => pages.value.join(''));
	const before = ref<number | null>();
	const truncated = ref(false);
	const loading = ref(false);
	const failed = ref(false);
	const loaded = ref(false);

	async function load() {
		if (signal.aborted || loading.value || before.value === null) return;
		const initial = !loaded.value;
		loading.value = true;
		failed.value = false;
		try {
			const query = new URLSearchParams({ logId: props.logId });
			if (before.value !== undefined) query.set('before', String(before.value));
			const page = await client.request(
				'sessions/' + props.id + '/history?' + query,
				'GET',
				undefined,
				SessionHistoryPageSchema,
			);
			signal.throwIfAborted();
			const viewport = scroller.value;
			const previousHeight = viewport?.scrollHeight ?? 0;
			const previousTop = viewport?.scrollTop ?? 0;
			pages.value.unshift(page.data);
			before.value = page.before;
			truncated.value = page.truncated;
			loaded.value = true;
			await nextTick();
			if (viewport && !signal.aborted)
				viewport.scrollTop = initial
					? viewport.scrollHeight
					: previousTop + viewport.scrollHeight - previousHeight;
		} catch (cause) {
			if (!signal.aborted) {
				failed.value = true;
				client.report(cause);
			}
		} finally {
			loading.value = false;
		}
	}

	function checkTop() {
		if (loaded.value && !failed.value && (scroller.value?.scrollTop ?? Infinity) <= 16) void load();
	}

	onMounted(load);
	onScopeDispose(() => controller.abort());
</script>

<template>
	<UiDialog
		:open="true"
		:title="t('suspendedSession.history')"
		:description="name"
		:close-label="t('cancel')"
		size="lg"
		@update:open="(value) => !value && emit('close')"
	>
		<div
			ref="scroller"
			class="workspace-output-history"
			data-ui-selection="text"
			:aria-label="t('suspendedSession.history')"
			:aria-busy="loading"
			tabindex="0"
			@scroll.passive="checkTop"
			@wheel.passive="(event) => event.deltaY < 0 && checkTop()"
		>
			<pre v-if="text">{{ text }}</pre>
			<p v-else-if="loaded" role="status">{{ t('suspendedSession.emptyOutput') }}</p>
		</div>
		<template #footer>
			<p v-if="truncated && before === null" class="workspace-output-note" role="status">
				{{ t('suspendedSession.truncated') }}
			</p>
			<UiButton v-if="before !== null" :loading="loading" @click="load">
				{{ t(failed ? 'suspendedSession.retry' : 'suspendedSession.older') }}
			</UiButton>
		</template>
	</UiDialog>
</template>

<style scoped>
	.workspace-output-history {
		min-block-size: min(38dvh, 360px);
		max-block-size: min(55dvh, 620px);
		overflow: auto;
		overflow-anchor: none;
		overscroll-behavior: contain;
		padding: 12px;
		border: 1px solid var(--ui-border);
		border-radius: 8px;
		color: var(--ui-text);
		background: var(--ui-surface);
	}
	.workspace-output-history pre {
		margin: 0;
		font:
			12px/1.4 ui-monospace,
			monospace;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.workspace-output-note {
		margin: 0 auto 0 0;
		color: var(--ui-muted);
		font-size: 12px;
	}
</style>
