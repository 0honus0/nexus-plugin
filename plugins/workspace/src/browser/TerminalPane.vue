<script setup lang="ts">
	import { onMounted, onScopeDispose, ref, watch, nextTick, computed, inject, useId } from 'vue';
	import { terminalScreen } from './terminal/terminal-screen';
	import { Terminal } from '@xterm/xterm';
	import { FitAddon } from '@xterm/addon-fit';
	import { WebLinksAddon } from '@xterm/addon-web-links';
	import { SearchAddon } from '@xterm/addon-search';
	import { useDocumentVisibility } from '@vueuse/core';
	import { ClipboardCopy, History, X } from '@lucide/vue';
	import { UiButton, UiDialog } from 'nexus-terminal/browser/ui';
	import type { PluginContextApi } from 'nexus-terminal/browser';
	import type { PluginWindowApi } from 'nexus-terminal/browser';
	import type { WorkspaceI18n } from './workspace-i18n';
	import type { SessionInfo } from '../shared/workspace-types';
	import { fitTerminalDimensions, type SessionTransport } from './use-session-transport';
	import type { SshRecovery } from './use-ssh-recovery';
	import '@xterm/xterm/css/xterm.css';
	import TerminalBackgroundLayer from './appearance/TerminalBackgroundLayer.vue';
	import { useBackgroundView, useWorkspaceBackground } from './appearance/workspace-background';
	import { useWorkspaceCatalog, useWorkspaceDisplay } from './catalog/workspace-catalog';
	import { terminalDisplayStyle } from './appearance/terminal-display';
	import type { LayoutProfile } from '../shared/layout-types.js';
	import type { TerminalInput } from './terminal/terminal-input';
	import { useTerminalInteractions } from './terminal/use-terminal-interactions';
	import { useRemoteClipboard } from './terminal/remote-clipboard';
	import { TerminalCheckpoints } from './terminal/terminal-checkpoint';
	import { TerminalEchoLayer } from './terminal/terminal-echo-layer';
	import TerminalSelectionTools from './terminal/TerminalSelectionTools.vue';
	import TerminalSearch from './terminal/TerminalSearch.vue';
	import WorkspaceReconnectNotice from './WorkspaceReconnectNotice.vue';
	import WorkspaceRetainedOutput from './WorkspaceRetainedOutput.vue';
	import { panePresentationKey } from './presentation/pane-presentation';
	const props = defineProps<{
		session: SessionInfo;
		host?: string;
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
	const emit = defineEmits<{ predictionChange: [enabled: boolean]; inputChange: [enabled: boolean] }>();
	const root = ref<HTMLElement>();
	const inputId = useId();
	const container = ref<HTMLElement>();
	const search = ref<InstanceType<typeof TerminalSearch>>();
	const active = computed(() => props.active && props.view.state.value.mode !== 'minimized');
	const historyOpen = ref(false);
	const visibility = useDocumentVisibility();
	const foreground = computed(() => active.value && props.view.state.value.focused && visibility.value === 'visible');
	const available = computed(() => foreground.value && !historyOpen.value && !search.value?.visible);

	function report(code: string) {
		props.ctx.app.log.report({ level: 'error', code, userVisible: true });
	}

	const { pending, reviewing, writing, offer, dismiss, confirm } = useRemoteClipboard(
		() =>
			available.value &&
			props.transport.canInput.value &&
			!props.view.signal.aborted &&
			!props.ctx.signal.aborted,
		report,
	);
	watch([() => props.host, () => props.session.name, () => props.session.id], dismiss, { flush: 'sync' });
	const interactive = computed(() => available.value && !reviewing.value);
	watch(
		() => interactive.value && props.transport.canInput.value,
		(enabled) => emit('inputChange', enabled),
		{ flush: 'sync', immediate: true },
	);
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
	let checkpoints: TerminalCheckpoints | undefined;

	function updateHistoryBoundary() {
		const buffer = terminal?.buffer.active;
		atHistoryBoundary.value = !!buffer && buffer.type === 'normal' && buffer.baseY > 0 && buffer.viewportY === 0;
	}

	function openRetainedOutput() {
		if (historyOpen.value || !historyAvailable.value || !atHistoryBoundary.value) return;
		historyOpen.value = true;
	}

	watch([active, () => props.session.outputLogId], () => {
		historyOpen.value = false;
	});

	function resize() {
		if (frame) return;
		frame = requestAnimationFrame(() => {
			frame = 0;
			if (!props.active || !root.value?.clientWidth || !terminal || !ready) return;
			if (terminal.options.fontSize !== interactions.size.value)
				terminal.options.fontSize = interactions.size.value;
			const dimensions = fitTerminalDimensions(fit.proposeDimensions());
			if (!dimensions) return;
			if (terminal.cols === dimensions.cols && terminal.rows === dimensions.rows) return;
			echo?.reset();
			terminal.resize(dimensions.cols, dimensions.rows);
			if (props.transport.send({ type: 'resize', cols: terminal.cols, rows: terminal.rows }))
				checkpoints?.update();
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
	watch(
		[props.transport.connected, props.transport.terminalClosed],
		() => {
			echo?.reset();
			checkpoints?.clear();
		},
		{ flush: 'sync' },
	);
	watch(
		() => props.active,
		async (shown) => {
			echo?.reset();
			if (!shown) return;
			await nextTick();
			if (!active.value) return;
			resize();
			if (interactive.value && matchMedia('(pointer: fine)').matches) terminal?.focus();
		},
	);
	let hoveredLink: { uri: string; named: boolean } | undefined;

	function openLink(uri: string, named: boolean) {
		const url = URL.parse(uri);
		if (
			!url ||
			!['https:', 'http:'].includes(url.protocol) ||
			!interactive.value ||
			terminal?.modes.mouseTrackingMode !== 'none'
		)
			return;
		if (named && !window.confirm(props.i18n.t('confirmTerminalLink', { url: url.href }))) return;
		window.open(url.href, '_blank', 'noopener,noreferrer');
	}

	function leaveLink() {
		hoveredLink = undefined;
	}

	onMounted(() => {
		terminal = new Terminal({
			linkHandler: {
				activate: (_, uri) => openLink(uri, true),

				hover: (_, uri) => {
					hoveredLink = { uri, named: true };
				},

				leave: leaveLink,
			},
			fontFamily: display.value.fontFamily,
			fontSize: interactions.size.value,
			cursorBlink: true,
			allowTransparency: true,
			scrollback: 2000,
			// The official search add-on uses terminal decorations for result counts and highlights.
			allowProposedApi: true,
		});
		terminal.parser.registerOscHandler(52, offer);
		terminal.loadAddon(
			new WebLinksAddon((_, uri) => openLink(uri, false), {
				hover: (_, uri) => {
					hoveredLink = { uri, named: false };
				},

				leave: leaveLink,
			}),
		);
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
		checkpoints = new TerminalCheckpoints(
			terminal,
			() => !!echo?.settled && props.transport.canInput.value,
			props.transport.checkpoint,
		);
		unsubscribe = props.transport.subscribe((message) => {
			if (message.type === 'snapshot') {
				ready = false;
				if (message.incomplete)
					props.ctx.app.log.report({ level: 'warn', code: 'WORKSPACE_REPLAY_INCOMPLETE', userVisible: true });
				if (!message.closed && !message.lost) checkpoints!.restore(message);
				echo!.snapshot(
					message.data,
					message.cols,
					message.rows,
					() => {
						if (!terminal) return;
						ready = true;
						updateHistoryBoundary();
						props.transport.ready(message);
						checkpoints?.update();
						resize();
						if (
							interactive.value &&
							props.transport.canInput.value &&
							matchMedia('(pointer: fine)').matches
						)
							terminal.focus();
					},
					message.tail,
				);
			} else if (message.type === 'output') {
				echo!.write(message.data);
				checkpoints!.update(message.data.byteLength);
			} else echo!.reset();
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

		active: () => interactive.value,

		onFind: () => search.value?.open(true),

		onLinkTap(point) {
			const screen = terminalScreen(terminal);
			if (!screen || !interactive.value) return false;
			const box = screen.getBoundingClientRect();
			if (point.x < box.left || point.x >= box.right || point.y < box.top || point.y >= box.bottom) return false;
			// Ask the same xterm providers as a mouse hover. No synthetic
			// button presses or access to private renderer and OSC state.
			screen.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: point.x, clientY: point.y }));
			if (!hoveredLink) return false;
			openLink(hoveredLink.uri, hoveredLink.named);
			return true;
		},

		canInput: () => props.transport.canInput.value,

		canOpenHistory: () => historyAvailable.value && atHistoryBoundary.value,

		onHistory: openRetainedOutput,

		fontSize: () => fontSize.value,

		onFontSizeChange(size) {
			if (!presentation) return;
			presentation.scales.terminal = size;
			presentation.changed('terminal');
		},

		resize,

		onPaste: () => echo?.ignoreInput(),

		report,
	});
	watch(fontSize, (size) => {
		if (size === interactions.size.value) return;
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
		checkpoints?.clear();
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
			:active="active && !historyOpen"
			:compact="view.state.value.compact"
			:trigger-target="searchTrigger"
			:highlight-limit="searchHighlightLimit"
			:i18n="i18n"
			@clear-selection="terminal?.clearSelection()"
			@focus-terminal="interactive && terminal?.focus()"
			@reveal-match="revealSearchMatch"
		/>
		<div
			ref="root"
			class="workspace-terminal"
			:style="hasBackground ? { background: 'transparent' } : undefined"
			:aria-label="session.name"
		/>
		<UiButton
			v-if="historyAvailable && atHistoryBoundary && !historyOpen"
			class="workspace-terminal-history"
			@click="openRetainedOutput"
		>
			<History :size="15" />{{ i18n.t('suspendedSession.history') }}
		</UiButton>
		<div v-if="pending && !reviewing" class="workspace-copy-request" role="status">
			<UiButton appearance="ghost" @click="reviewing = true">
				<ClipboardCopy :size="16" />{{ i18n.t('selection.reviewCopy') }}
			</UiButton>
			<UiButton appearance="ghost" icon-only :aria-label="i18n.t('selection.dismissCopy')" @click="dismiss">
				<X :size="16" />
			</UiButton>
		</div>
		<UiDialog
			v-if="pending"
			:open="reviewing"
			:title="i18n.t('selection.confirmCopy')"
			:close-label="i18n.t('cancel')"
			:close-disabled="writing"
			@update:open="(open) => !open && dismiss()"
		>
			<p class="workspace-copy-source">
				<bdi>{{ session.name }}</bdi><template v-if="host">
					· <bdi>{{ host }}</bdi></template
				>
			</p>
			<pre class="workspace-copy-preview" data-ui-selection="text" tabindex="0">{{ pending }}</pre>
			<template #footer>
				<UiButton autofocus :disabled="writing" @click="dismiss">{{ i18n.t('cancel') }}</UiButton>
				<UiButton tone="primary" :loading="writing" @click="confirm">{{
					i18n.t('selection.copyOnce')
				}}</UiButton>
			</template>
		</UiDialog>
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
		<WorkspaceReconnectNotice
			v-if="transport.attached.value ? transport.sshLost.value : !transport.connecting.value"
			:transport="transport"
			:recovery="recovery"
			:i18n="i18n"
		/>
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
		inset-block-start: 8px;
		inset-inline-start: 8px;
		--ui-button-background: var(--ui-raised);
	}
	.workspace-copy-request {
		position: absolute;
		z-index: 3;
		inset: auto 8px 8px auto;
		display: flex;
		padding: 4px;
		border: 1px solid var(--ui-border);
		border-radius: 14px;
		background: var(--ui-raised);
		box-shadow: 0 4px 16px #0002;
	}
	.workspace-copy-source {
		margin: 0 0 12px;
		font-weight: 500;
		overflow-wrap: anywhere;
	}
	.workspace-copy-preview {
		max-height: 38dvh;
		overflow: auto;
		margin: 0;
		padding: 12px;
		border: 1px solid var(--ui-border);
		border-radius: 9px;
		background: var(--ui-background);
		font:
			14px/1.5 ui-monospace,
			monospace;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		unicode-bidi: plaintext;
	}
</style>
