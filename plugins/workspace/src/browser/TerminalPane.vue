<script setup lang="ts">
	import { onMounted, onScopeDispose, ref, watch, nextTick, computed, inject, useId } from 'vue';
	import { Terminal } from '@xterm/xterm';
	import { FitAddon } from '@xterm/addon-fit';
	import { SearchAddon } from '@xterm/addon-search';
	import { History } from '@lucide/vue';
	import { UiButton } from 'nexus-terminal/browser/ui';
	import type { PluginContextApi } from 'nexus-terminal/browser';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import type { WorkspaceI18n } from './workspace-i18n';
	import type { SessionInfo } from '../shared/workspace-types';
	import type { SessionTransport } from './use-session-transport';
	import type { SshRecovery } from './use-ssh-recovery';
	import '@xterm/xterm/css/xterm.css';
	import TerminalBackgroundLayer from './appearance/TerminalBackgroundLayer.vue';
	import { useBackgroundView, useWorkspaceBackground } from './appearance/workspace-background';
	import { useWorkspaceCatalog, useWorkspaceDisplay } from './catalog/workspace-catalog';
	import { terminalDisplayStyle } from './appearance/terminal-display';
	import type { LayoutProfile } from '../shared/layout-types.js';
	import type { TerminalInput } from './terminal/terminal-input';
	import { useTerminalInteractions } from './terminal/use-terminal-interactions';
	import { TerminalEchoLayer } from './terminal/terminal-echo-layer';
	import TerminalSelectionTools from './terminal/TerminalSelectionTools.vue';
	import TerminalSearch from './terminal/TerminalSearch.vue';
	import WorkspaceReconnectNotice from './WorkspaceReconnectNotice.vue';
	import WorkspaceRetainedOutput from './WorkspaceRetainedOutput.vue';
	import { panePresentationKey } from './presentation/pane-presentation';
	const props = defineProps<{
		session: SessionInfo;
		transport: SessionTransport;
		recovery: SshRecovery;
		active: boolean;
		input: TerminalInput;
		profile: LayoutProfile;
		searchTrigger?: HTMLElement;
		ctx: PluginContextApi;
		view: PluginWindowApi;
		i18n: WorkspaceI18n;
	}>();
	const emit = defineEmits<{ predictionChange: [enabled: boolean]; searchChange: [visible: boolean] }>();
	const root = ref<HTMLElement>();
	const inputId = useId();
	const container = ref<HTMLElement>();
	const search = ref<InstanceType<typeof TerminalSearch>>();
	watch(
		() => search.value?.visible ?? false,
		(visible) => emit('searchChange', visible),
		{ flush: 'sync' },
	);
	const active = computed(() => props.active && props.view.state.value.mode !== 'minimized');
	const historyOpen = ref(false);
	const atHistoryBoundary = ref(false);
	const historyAvailable = computed(
		() => active.value && !!props.session.outputLogId && props.transport.attached.value && !search.value?.visible,
	);
	const catalog = useWorkspaceCatalog();
	const { display } = useWorkspaceDisplay();
	const presentation = inject(panePresentationKey, undefined);
	const fontSize = computed(() => presentation?.scales.terminal ?? display.value.fontSizes[props.profile]);
	const background = useWorkspaceBackground();
	const { settings: backgroundSettings, windowVisible } = useBackgroundView();
	const hasBackground = computed(
		() => backgroundSettings.value.enabled && !!(background.imageUrl.value || background.html.value),
	);
	const selectedTheme = catalog.colors;
	let terminal: Terminal | undefined,
		observer: ResizeObserver | undefined,
		frame = 0,
		ready = false;
	const fit = new FitAddon();
	const searchHighlightLimit = 1000;
	const searchAddon = new SearchAddon({ highlightLimit: searchHighlightLimit });
	let unsubscribe: (() => void) | undefined;
	let unbindInput: (() => void) | undefined;
	let unbindEcho: (() => void) | undefined;
	let echo: TerminalEchoLayer | undefined;
	let touchStart: { y: number; at: number } | undefined;

	function updateHistoryBoundary() {
		const buffer = terminal?.buffer.active;
		atHistoryBoundary.value = !!buffer && buffer.type === 'normal' && buffer.baseY > 0 && buffer.viewportY === 0;
	}

	function openRetainedOutput() {
		if (!historyAvailable.value || !atHistoryBoundary.value) return;
		interactions.close();
		historyOpen.value = true;
	}

	function beginHistoryGesture(event: TouchEvent) {
		touchStart =
			event.touches.length === 1 && historyAvailable.value && atHistoryBoundary.value
				? { y: event.touches[0].clientY, at: event.timeStamp }
				: undefined;
	}

	function endHistoryGesture(event: TouchEvent) {
		const initial = touchStart;
		touchStart = undefined;
		if (!initial || event.touches.length || event.timeStamp - initial.at >= 400) return;
		if ((event.changedTouches[0]?.clientY ?? initial.y) - initial.y > 32) openRetainedOutput();
	}

	watch([active, () => props.session.outputLogId], () => {
		historyOpen.value = false;
	});

	function retryWithKey(event: KeyboardEvent) {
		if (
			!props.active ||
			!props.recovery.canRetry.value ||
			event.isComposing ||
			event.repeat ||
			event.ctrlKey ||
			event.altKey ||
			event.metaKey ||
			(event.key !== 'Enter' && event.key.length !== 1)
		)
			return;
		event.preventDefault();
		event.stopImmediatePropagation();
		props.recovery.retry();
	}

	function resize() {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(() => {
			if (!props.active || !root.value?.clientWidth || !terminal || !ready) return;
			terminal.options.fontSize = interactions.size.value;
			// Docking and re-showing a pane briefly produces zero-size content boxes.
			// Never propagate that transient geometry to the remote PTY or truncate its buffer.
			const dimensions = fit.proposeDimensions();
			if (!dimensions || dimensions.cols < 10 || dimensions.rows < 3) return;
			if (terminal.cols === dimensions.cols && terminal.rows === dimensions.rows) return;
			echo?.reset();
			terminal.resize(dimensions.cols, dimensions.rows);
			props.transport.send({ type: 'resize', cols: terminal.cols, rows: terminal.rows });
		});
	}

	function applyTheme() {
		if (!terminal) return;
		terminal.options.theme = {
			...selectedTheme.value,
			scrollbarSliderBackground: selectedTheme.value.foreground.slice(0, 7) + '30',
			scrollbarSliderHoverBackground: selectedTheme.value.foreground.slice(0, 7) + '55',
			scrollbarSliderActiveBackground: selectedTheme.value.foreground.slice(0, 7) + '80',
			...(hasBackground.value ? { background: '#00000000' } : {}),
		};
	}

	function revealSearchMatch(): void {
		requestAnimationFrame(() => {
			if (!active.value || !terminal || !search.value?.visible) return;
			const row = terminal.getSelectionPosition()?.start.y;
			const { viewportY } = terminal.buffer.active;
			// The search add-on scrolls relative to the previous viewport during a resize.
			if (row !== undefined && (row < viewportY || row >= viewportY + terminal.rows))
				terminal.scrollToLine(Math.max(0, row - Math.floor(terminal.rows / 2)));
		});
	}

	watch([selectedTheme, hasBackground], applyTheme);
	watch(
		() => catalog.state.value.preferences.localEcho,
		() => echo?.reset(),
	);
	watch([props.transport.connected, props.transport.terminalClosed], () => echo?.reset(), { flush: 'sync' });
	watch(
		() => props.active,
		async (shown) => {
			echo?.reset();
			if (!shown) return;
			await nextTick();
			if (!active.value) return;
			resize();
			if (!historyOpen.value && !search.value?.visible && matchMedia('(pointer: fine)').matches)
				terminal?.focus();
		},
	);
	onMounted(() => {
		terminal = new Terminal({
			fontFamily: display.value.fontFamily,
			fontSize: interactions.size.value,
			cursorBlink: true,
			allowTransparency: true,
			scrollback: 2000,
			// The official search add-on uses terminal decorations for result counts and highlights.
			allowProposedApi: true,
		});
		terminal.loadAddon(fit);
		terminal.loadAddon(searchAddon);
		const unbind = props.input.bindCursorMode(() => terminal?.modes.applicationCursorKeysMode ?? false);
		unbindInput = unbind;
		terminal.open(root.value!);
		terminal.onScroll(updateHistoryBoundary);
		if (terminal.textarea) terminal.textarea.id = inputId;
		applyTheme();
		echo = new TerminalEchoLayer(
			terminal,
			() => catalog.state.value.preferences.localEcho,
			(enabled) => emit('predictionChange', enabled),
		);
		unbindEcho = props.input.onSent((data, predict) => echo?.input(data, predict && ready));
		unsubscribe = props.transport.subscribe((message) => {
			if (message.type === 'snapshot') {
				ready = false;
				echo!.snapshot(message.data, message.cols, message.rows, () => {
					if (!terminal) return;
					ready = true;
					updateHistoryBoundary();
					props.transport.ready(message);
					resize();
					if (
						active.value &&
						!historyOpen.value &&
						!search.value?.visible &&
						matchMedia('(pointer: fine)').matches
					)
						terminal.focus();
				});
			} else if (message.type === 'output') echo!.write(message.data);
			else echo!.reset();
		});
		terminal.onData((data) => {
			if (ready) props.input.send(data);
		});
		observer = new ResizeObserver(resize);
		observer.observe(root.value!);
	});
	const interactions = useTerminalInteractions({
		root,
		frame: container,

		terminal: () => terminal,

		active: () => active.value,

		onFind: () => search.value?.open(true),

		canInput: () => ready && props.transport.connected.value && !props.transport.terminalClosed.value,

		fontSize: () => fontSize.value,

		onFontSizeChange(size) {
			if (!presentation) return;
			presentation.scales.terminal = size;
			presentation.changed('terminal');
		},

		resize,

		onPaste: () => echo?.ignoreInput(),

		report: (code) => props.ctx.app.log.report({ level: 'error', code, userVisible: true }),
	});
	watch(fontSize, (size) => {
		interactions.size.value = size;
		resize();
	});
	watch(
		() => display.value.fontFamily,
		(family) => {
			if (!terminal) return;
			echo?.reset();
			terminal.options.fontFamily = family;
			resize();
		},
	);
	onScopeDispose(() => {
		cancelAnimationFrame(frame);
		unsubscribe?.();
		unbindInput?.();
		unbindEcho?.();
		echo?.dispose();
		observer?.disconnect();
		terminal?.dispose();
		terminal = undefined;
	});
</script>
<template>
	<div
		ref="container"
		class="workspace-terminal-frame"
		:class="{ 'has-background': hasBackground }"
		:style="{
			...terminalDisplayStyle(display),
			'--workspace-terminal-background': selectedTheme.background,
			'--workspace-terminal-foreground': selectedTheme.foreground,
		}"
	>
		<TerminalBackgroundLayer
			:settings="backgroundSettings"
			:image-url="background.imageUrl.value"
			:html="background.html.value"
			:animated="background.animated.value"
			:active="active && windowVisible"
		/>
		<TerminalSearch
			ref="search"
			:addon="searchAddon"
			:active="active"
			:compact="profile === 'compact'"
			:trigger-target="searchTrigger"
			:highlight-limit="searchHighlightLimit"
			:i18n="i18n"
			@open="interactions.close()"
			@clear-selection="terminal?.clearSelection()"
			@focus-terminal="terminal?.focus()"
			@reveal-match="revealSearchMatch"
		/>
		<div
			ref="root"
			class="workspace-terminal"
			:style="hasBackground ? { background: 'transparent' } : undefined"
			:aria-label="session.name"
			:tabindex="transport.sshLost.value ? 0 : undefined"
			@keydown.capture="retryWithKey"
			@compositionend="active && recovery.canRetry.value && recovery.retry()"
			@wheel.passive="(event) => !event.ctrlKey && !event.metaKey && event.deltaY < 0 && openRetainedOutput()"
			@touchstart.passive="beginHistoryGesture"
			@touchend.passive="endHistoryGesture"
			@touchcancel.passive="touchStart = undefined"
		/>
		<UiButton
			v-if="historyAvailable && atHistoryBoundary && !historyOpen"
			class="workspace-terminal-history"
			density="compact"
			@click="openRetainedOutput"
		>
			<History :size="15" />{{ i18n.t('suspendedSession.history') }}
		</UiButton>
		<WorkspaceRetainedOutput
			v-if="historyOpen && session.outputLogId"
			:id="session.id"
			:log-id="session.outputLogId"
			:name="session.name"
			:ctx="ctx"
			:signal="view.signal"
			:i18n="i18n"
			@close="historyOpen = false"
		/>
		<TerminalSelectionTools :controls="interactions" :i18n="i18n" />
		<WorkspaceReconnectNotice v-if="transport.sshLost.value" :recovery="recovery" :i18n="i18n" />
	</div>
</template>

<style scoped>
	.workspace-terminal-frame {
		container: workspace-terminal / inline-size;
		display: flex;
		flex-direction: column;
	}
	.workspace-terminal-frame > .workspace-terminal {
		position: relative;
		inset: auto;
		min-height: 0;
		flex: 1;
	}
	.workspace-terminal-history {
		position: absolute;
		z-index: 2;
		inset-block-start: 6px;
		inset-inline-start: 6px;
	}
</style>
