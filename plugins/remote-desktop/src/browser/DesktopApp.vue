<script setup lang="ts">
	import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue';
	import { useStorage } from '@vueuse/core';
	import {
		CircleAlert,
		ArrowDownUp,
		Ellipsis,
		KeyboardOff,
		Scan,
		RotateCw,
		CircleOff,
		Clipboard,
		ClipboardType,
		Keyboard,
		LoaderCircle,
		Maximize,
		Minimize,
		Monitor,
		PanelsTopLeft,
		Pin,
		Plus,
		Pointer,
		Search,
		Touchpad,
		Unplug,
		Zap,
	} from '@lucide/vue';
	import { useI18n } from 'vue-i18n';
	import { PluginHttpError, type PluginWindowProps } from 'nexus-terminal/browser';
	import {
		UiActionCard,
		UiButton,
		UiEmptyState,
		UiDropdownMenu,
		UiInput,
		UiLoadingTiles,
		UiTransition,
	} from 'nexus-terminal/browser/ui';
	import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
	import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
	import { readWithRetry } from '../../../../shared/browser/async/read-with-retry.mjs';
	import { credentialTarget } from '../../../../shared/browser/connections/credential-target';
	import ConnectionEndpoint from '../../../../shared/browser/connections/ConnectionEndpoint.vue';
	import ConnectionGroups from '../../../../shared/browser/connections/ConnectionGroups.vue';
	import { groupConnections } from '../../../../shared/browser/connections/group-connections.mjs';
	import {
		DesktopDisplaySchema,
		type DesktopCertificate,
		type DesktopDisplay,
		type DesktopMode,
		type DesktopProtocol,
		type DesktopSessionInput,
	} from '../shared/desktop-session';
	import type {
		NativeRemoteDesktopPeer,
		RemoteDesktopKey,
		RemoteDesktopPeer,
		RemoteDesktopPeerOptions,
		RemoteDesktopState,
		RemoteTouchMode,
	} from './desktop-peer';
	import FileClipboardDialog from './FileClipboardDialog.vue';
	import RdpCertificateDialog from './RdpCertificateDialog.vue';
	import TextClipboardDialog from './TextClipboardDialog.vue';
	import CreateDesktopConnection from './CreateDesktopConnection.vue';
	import { requestDesktopModes, requestDesktopSession } from './desktop-session-client';
	import { messages } from './messages';

	const props = defineProps<
		PluginWindowProps & {
			connections: ConnectionsClientApi;
			credentials: CredentialsClientApi;
			dependencySignal: AbortSignal;
		}
	>();
	const { t, n } = useI18n({ useScope: 'local', messages });
	const viewport = ref<HTMLElement>();
	const app = ref<HTMLElement>();
	const toolbar = ref<HTMLElement>();
	const toolbarHandle = ref<HTMLButtonElement>();
	const mobileInput = ref<HTMLTextAreaElement>();
	const keyboardOpen = ref(false);
	const extraKeys = ref(false);
	const dockTop = ref(false);
	const screen = ref<HTMLElement>();
	const keyboardRatio = ref<number>();
	let restoreTimer: ReturnType<typeof setTimeout> | undefined;
	const hasTouch = navigator.maxTouchPoints > 0;
	const touchModeKey = 'nexus.remote-desktop.touch-mode';
	const touchMode = ref<RemoteTouchMode>('direct');
	if (hasTouch) {
		try {
			if (localStorage.getItem(touchModeKey) === 'touchpad') touchMode.value = 'touchpad';
		} catch {
			// Touch input remains available when browser storage is blocked.
		}
	}
	const connectionId = ref('');
	const pendingRevision = ref<number>();
	const createOpen = ref(false);
	const mode = ref<DesktopMode>('native');
	const search = ref('');
	const query = computed(() => search.value.trim().toLocaleLowerCase());
	const guacamole = ref<boolean>();
	const queryingModes = ref(false);
	const modeFailed = ref(false);
	const editing = ref('');
	const loadingCatalog = ref(false);
	const component = new AbortController();
	const lifetime = AbortSignal.any([props.view.signal, props.dependencySignal, component.signal]);
	const state = ref<RemoteDesktopState>('idle');
	const toolbarPinned = useStorage('nexus.remote-desktop.toolbar-pinned', false, undefined, {
		onError: () => undefined,
	});
	const toolbarShown = ref(false);
	const nativeFullscreen = ref(false);
	const activeSession = shallowRef<Readonly<{ name: string; protocol: DesktopProtocol; mode: DesktopMode }>>();
	const sessionDisplay = shallowRef<DesktopDisplay>();
	const textDialog = ref(false);
	const remoteClipboardText = ref<string | null>(null);
	const textClipboard = shallowRef<RemoteDesktopPeer['textClipboard']>();
	const filesDialog = ref(false);
	watch([textDialog, filesDialog], ([text, files]) => {
		if (text || files) toolbarShown.value = false;
	});
	const virtualModifiers = [
		{ label: 'Ctrl', key: 'Control', code: 'ControlLeft' },
		{ label: 'Alt', key: 'Alt', code: 'AltLeft' },
		{ label: 'Shift', key: 'Shift', code: 'ShiftLeft' },
		{ label: 'Super', key: 'Meta', code: 'MetaLeft' },
	];
	const commonKeys = [
		{ label: 'Esc', key: 'Escape' },
		{ label: 'Tab', key: 'Tab' },
	];
	const virtualKeys = [
		{ label: '←', key: 'ArrowLeft' },
		{ label: '↑', key: 'ArrowUp' },
		{ label: '↓', key: 'ArrowDown' },
		{ label: '→', key: 'ArrowRight' },
		{ label: 'Del', key: 'Delete' },
		{ label: 'Ins', key: 'Insert' },
		{ label: 'Home', key: 'Home' },
		{ label: 'End', key: 'End' },
		{ label: 'PgUp', key: 'PageUp' },
		{ label: 'PgDn', key: 'PageDown' },
		...Array.from({ length: 12 }, (_, index) => ({ label: 'F' + (index + 1), key: 'F' + (index + 1) })),
	];
	const heldModifiers = ref(new Set<string>());
	const fileClipboard = shallowRef<RemoteDesktopPeer['fileClipboard']>();
	const certificate = ref<DesktopCertificate>();
	let peer: RemoteDesktopPeer | undefined;
	let attempt: AbortController | undefined;
	let connectionTimer: ReturnType<typeof setTimeout> | undefined;
	let displayTimer: ReturnType<typeof setTimeout> | undefined;
	let windowDisplay: DesktopDisplay | undefined;
	let observer: ResizeObserver | undefined;

	const catalog = computed(() => {
		if (lifetime.aborted) return { items: [], loaded: false };
		return {
			items: props.connections.catalog.value.connections.filter(({ type }) => type !== 'ssh'),
			loaded: props.connections.loaded.value,
		};
	});
	const connections = computed(() => catalog.value.items);
	const foreground = computed(() => props.view.state.value.focused && props.view.state.value.mode !== 'minimized');
	const pendingId = computed(() => editing.value || (state.value === 'connecting' ? connectionId.value : ''));
	const blocked = computed(() => !!pendingId.value || !!certificate.value);
	const touchActions = computed(() => [
		{ id: 'fit', label: t('fitScreen'), icon: Scan },
		{
			id: 'fullscreen',
			label: t(nativeFullscreen.value ? 'exitFullscreen' : 'fullscreen'),
			icon: nativeFullscreen.value ? Minimize : Maximize,
		},
		{ id: 'text', label: t('clipboard.title'), icon: ClipboardType, separatorBefore: true },
		...(fileClipboard.value ? [{ id: 'files', label: t('files.title'), icon: Clipboard }] : []),
		{ id: 'disconnect', label: t('disconnect'), icon: Unplug, separatorBefore: true, tone: 'danger' as const },
	]);

	function selectTouchAction(id: string): void {
		switch (id) {
			case 'fit':
				peer?.fitScreen();
				break;
			case 'fullscreen':
				void fullscreen();
				break;
			case 'text':
				textDialog.value = true;
				break;
			case 'files':
				filesDialog.value = true;
				break;
			case 'disconnect':
				stop();
				break;
		}
	}

	const groups = computed(() =>
		groupConnections(
			connections.value.filter(({ id, name, host, port, tags }) => {
				if (!query.value || (state.value === 'connecting' && id === connectionId.value)) return true;
				return [name, `${displayHost(host)}:${port}`, ...tags].some((value) =>
					value.toLocaleLowerCase().includes(query.value),
				);
			}),
			(connection) => connection.tags,
		),
	);
	const selected = computed(() => connections.value.find(({ id }) => id === connectionId.value));
	const connectingGroups = computed(() => {
		if (state.value !== 'connecting' || !selected.value) return undefined;
		return selected.value.tags.length ? selected.value.tags : [''];
	});
	const toolbarFixed = computed(() => toolbarPinned.value && !nativeFullscreen.value);
	const hideToolbar = computed(
		() => !toolbarFixed.value && !toolbarShown.value && !textDialog.value && !filesDialog.value,
	);
	const sessionDetails = computed(() => {
		const session = activeSession.value;
		if (!session) return '';
		const display = sessionDisplay.value;
		const engine = session.mode === 'guacamole' ? 'Guacd' : session.protocol === 'vnc' ? 'noVNC' : 'IronRDP';
		return [session.protocol.toUpperCase(), engine, display && `${display.width} × ${display.height}`]
			.filter(Boolean)
			.join(' · ');
	});

	function displayHost(host: string): string {
		return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
	}

	function needsPassword(connection: Connection): boolean {
		return !!credentialTarget(
			connection,
			connections.value,
			props.credentials.loaded.value ? props.credentials.items.value : undefined,
		);
	}

	function editCredential(id: string): void {
		stop('idle');
		connectionId.value = id;
		editing.value = id;
	}

	function finishEditor(saved?: Connection): void {
		const id = editing.value;
		editing.value = '';
		if (!id || lifetime.aborted || !saved || saved.id !== id || saved.type === 'ssh') return;
		void start(id, saved.updatedAt, undefined, false);
	}

	async function loadModes(): Promise<void> {
		if (queryingModes.value || lifetime.aborted) return;
		queryingModes.value = true;
		try {
			const result = await requestDesktopModes(props.context.app.http, lifetime);
			if (lifetime.aborted) return;
			guacamole.value = result.guacamole;
			modeFailed.value = false;
		} catch {
			if (!lifetime.aborted) {
				modeFailed.value = true;
				props.context.app.log.report({ code: 'DESKTOP_MODES_UNAVAILABLE', level: 'warn' });
			}
		} finally {
			if (!lifetime.aborted) queryingModes.value = false;
		}
	}

	async function loadCatalog(): Promise<void> {
		loadingCatalog.value = true;
		try {
			await props.connections.refresh(lifetime);
		} finally {
			if (!lifetime.aborted) loadingCatalog.value = false;
		}
	}

	function measureDisplay(): DesktopDisplay | undefined {
		const { clientWidth: width, clientHeight: height } = viewport.value ?? {};
		if (!width || !height) return;
		return { width: Math.max(320, Math.min(3840, width)), height: Math.max(240, Math.min(2160, height)), dpi: 96 };
	}

	function sameDisplay(first: DesktopDisplay | undefined, second: DesktopDisplay): boolean {
		return first?.width === second.width && first.height === second.height && first.dpi === second.dpi;
	}

	function rememberDisplay(): void {
		clearTimeout(displayTimer);
		if (!displayTimer || !windowDisplay || !connectionId.value) return;
		displayTimer = undefined;
		try {
			localStorage.setItem('nexus.remote-desktop.display.' + connectionId.value, JSON.stringify(windowDisplay));
		} catch {
			// Display sizing continues when site storage is unavailable.
		}
	}

	function initialDisplay(id: string): DesktopDisplay {
		try {
			const stored = DesktopDisplaySchema.safeParse(
				JSON.parse(localStorage.getItem('nexus.remote-desktop.display.' + id) ?? 'null'),
			);
			if (stored.success) return stored.data;
		} catch {
			// Fall back to the current viewport if the preference cannot be read.
		}
		return measureDisplay() ?? { width: 1280, height: 720, dpi: 96 };
	}

	function syncDisplay(): void {
		if (!peer || state.value !== 'connected' || !foreground.value) return;
		if (keyboardRatio.value) {
			if (!keyboardOpen.value) restoreDisplay();
			return;
		}
		const display = measureDisplay();
		if (!display) return;
		if (document.fullscreenElement !== app.value && !sameDisplay(windowDisplay, display)) {
			windowDisplay = display;
			clearTimeout(displayTimer);
			displayTimer = setTimeout(rememberDisplay, 250);
		}
		if (sameDisplay(sessionDisplay.value, display)) return;
		sessionDisplay.value = display;
		peer.resize(display);
	}

	function stop(next: RemoteDesktopState = 'disconnected'): void {
		rememberDisplay();
		windowDisplay = undefined;
		pendingRevision.value = undefined;
		activeSession.value = undefined;
		sessionDisplay.value = undefined;
		clearTimeout(connectionTimer);
		attempt?.abort();
		attempt = undefined;
		mobileInput.value?.blur();
		clearTimeout(restoreTimer);
		keyboardRatio.value = undefined;
		editing.value = '';
		if (mobileInput.value) mobileInput.value.value = '';
		releaseVirtualKeys();
		peer?.close();
		peer?.element.remove();
		peer = undefined;
		fileClipboard.value = undefined;
		filesDialog.value = false;
		textDialog.value = false;
		remoteClipboardText.value = null;
		textClipboard.value = undefined;
		toolbarShown.value = false;
		certificate.value = undefined;
		state.value = next;
		if (app.value && document.fullscreenElement === app.value)
			void document.exitFullscreen().catch(() => undefined);
	}

	function showFailure(code: string): void {
		stop('error');
		report(code);
	}

	async function start(
		id: string,
		expectedUpdatedAt: number,
		trust?: DesktopSessionInput['trust'],
		allowEdit = true,
	): Promise<void> {
		const chosen = connections.value.find((connection) => connection.id === id);
		if (!chosen || lifetime.aborted) return;
		if (chosen.updatedAt !== expectedUpdatedAt) return showFailure('DESKTOP_CONNECTION_CHANGED');
		if (allowEdit && needsPassword(chosen)) return editCredential(id);
		// The credential catalog may still be refreshing after the editor saved a new login.
		if (!allowEdit && chosen.type === 'rdp' && !chosen.credentialId) {
			report('DESKTOP_PASSWORD_REQUIRED');
			return;
		}
		stop('connecting');
		pendingRevision.value = expectedUpdatedAt;
		connectionId.value = id;
		const controller = new AbortController();
		attempt = controller;
		connectionTimer = setTimeout(() => {
			if (attempt === controller && state.value === 'connecting') showFailure('DESKTOP_CONNECT_TIMEOUT');
		}, 25_000);
		const signal = AbortSignal.any([lifetime, controller.signal]);
		const requested = initialDisplay(id);
		sessionDisplay.value = requested;
		try {
			const result = await requestDesktopSession(
				props.context.app.http,
				{ connectionId: chosen.id, expectedUpdatedAt, mode: mode.value, display: requested, trust },
				signal,
			);
			if (signal.aborted) return;
			if (result.kind === 'certificate') {
				clearTimeout(connectionTimer);
				state.value = 'idle';
				certificate.value = result;
				return;
			}
			// Keep only the established peer’s display identity, never a ticket, login or mutable catalog row.
			const protocol = result.kind === 'native' ? result.protocol : chosen.type;
			if (protocol === 'ssh') return showFailure('DESKTOP_PROTOCOL_UNSUPPORTED');
			activeSession.value = Object.freeze({ name: chosen.name, protocol, mode: result.kind });
			const url = props.context.app.ws.url('/desktop');
			const query = new URLSearchParams({ ticket: result.ticket }).toString();
			const options: RemoteDesktopPeerOptions = {
				hasTouch,
				fillViewport: protocol === 'rdp',
				touchMode: touchMode.value,
				mobileInput: mobileInput.value ?? null,

				onClipboard(text) {
					if (!signal.aborted) remoteClipboardText.value = text;
				},

				ownsSystemClipboard() {
					if (signal.aborted) return false;
					return foreground.value && document.hasFocus();
				},

				sendModifiedText(text) {
					if (signal.aborted || !heldModifiers.value.size) return false;
					if (/^[a-z0-9]$/iu.test(text)) {
						const code = /^\d$/u.test(text) ? `Digit${text}` : `Key${text.toUpperCase()}`;
						pressVirtualKey(text, code);
						return true;
					}
					releaseVirtualKeys();
					return false;
				},

				onState(next) {
					if (signal.aborted) return;
					if (next !== 'connecting') clearTimeout(connectionTimer);
					if (next === 'disconnected') {
						if (state.value === 'connecting') showFailure('DESKTOP_FAILED');
						else {
							stop();
							report('DESKTOP_DISCONNECTED', 'info');
						}
						return;
					}
					state.value = next;
					if (next === 'connected') {
						pendingRevision.value = undefined;
						syncDisplay();
						if (foreground.value) peer?.focus();
					}
				},

				onFailure(error) {
					if (!signal.aborted && error.code !== 'input_failed') showFailure('DESKTOP_FAILED');
				},

				onDiagnostic(code) {
					props.context.app.log.report({ code, level: 'warn' });
				},
			};
			if (result.kind === 'guacamole') {
				const { GuacamoleDesktop } = await import('./adapters/guacamole');
				if (signal.aborted) return;
				const gateway = new GuacamoleDesktop(options, url, protocol, requested);
				peer = gateway;
				textClipboard.value = gateway.textClipboard;
				screen.value?.append(gateway.element);
				gateway.connect(query);
			} else {
				const NativeDesktop =
					result.protocol === 'rdp'
						? (await import('./adapters/rdp-desktop')).RdpDesktop
						: (await import('./adapters/vnc-desktop')).VncDesktop;
				if (signal.aborted) return;
				const native: NativeRemoteDesktopPeer = new NativeDesktop(options);
				peer = native;
				textClipboard.value = native.textClipboard;
				fileClipboard.value = native.fileClipboard;
				screen.value?.append(native.element);
				native.connect({ ...result, socketUrl: url + '?' + query }, requested);
			}
		} catch (cause) {
			if (signal.aborted) return;
			if (
				allowEdit &&
				foreground.value &&
				cause instanceof PluginHttpError &&
				cause.code === 'DESKTOP_PASSWORD_REQUIRED'
			) {
				editCredential(id);
				return;
			}
			showFailure(cause instanceof PluginHttpError ? cause.code : 'DESKTOP_FAILED');
		}
	}

	function trustCertificate(permanent: boolean): void {
		if (!certificate.value || pendingRevision.value === undefined) return;
		const { host, port, fingerprint, previousFingerprint } = certificate.value;
		void start(connectionId.value, pendingRevision.value, {
			host,
			port,
			fingerprint,
			previousFingerprint,
			permanent,
		});
	}

	function openConnection({ id, updatedAt }: Connection): void {
		if (id === pendingId.value) stop('idle');
		else if (!blocked.value) void start(id, updatedAt);
	}

	function toggleKeyboard(): void {
		if (keyboardOpen.value) mobileInput.value?.blur();
		else mobileInput.value?.focus({ preventScroll: true });
	}

	function toggleVirtualModifier(key: RemoteDesktopKey): void {
		const held = heldModifiers.value;
		if (held.delete(key.code)) peer?.sendKey(key, false);
		else if (peer?.sendKey(key, true)) held.add(key.code);
	}

	function pressVirtualKey(key: string, code = key): void {
		const stroke = { key, code };
		if (peer?.sendKey(stroke, true)) peer.sendKey(stroke, false);
	}

	function pasteOnRemote(): void {
		releaseVirtualKeys();
		const control = virtualModifiers[0];
		if (!peer?.sendKey(control, true)) return;
		try {
			pressVirtualKey('v', 'KeyV');
		} finally {
			peer?.sendKey(control, false);
		}
	}

	function releaseVirtualKeys(): void {
		for (const key of virtualModifiers) {
			if (heldModifiers.value.delete(key.code)) peer?.sendKey(key, false);
		}
	}

	function keyboardFocused(): void {
		if (!peer || !sessionDisplay.value || state.value !== 'connected') return;
		clearTimeout(restoreTimer);
		keyboardOpen.value = true;
		keyboardRatio.value = sessionDisplay.value.width / sessionDisplay.value.height;
		peer.suspendAutoResize?.(true);
	}

	function restoreDisplay(): void {
		// The IME can keep resizing the viewport after focus has left the field.
		clearTimeout(restoreTimer);
		restoreTimer = setTimeout(() => {
			if (lifetime.aborted || keyboardOpen.value) return;
			keyboardRatio.value = undefined;
			void nextTick(() => {
				if (!keyboardRatio.value && !lifetime.aborted) {
					peer?.suspendAutoResize?.(false);
					syncDisplay();
				}
			});
		}, 250);
	}

	function keyboardBlurred(): void {
		extraKeys.value = false;
		if (keyboardRatio.value) restoreDisplay();
		keyboardOpen.value = false;
		releaseVirtualKeys();
	}

	function toggleTouchMode(): void {
		const next = touchMode.value === 'direct' ? 'touchpad' : 'direct';
		peer?.setTouchMode(next);
		touchMode.value = next;
		try {
			localStorage.setItem(touchModeKey, next);
		} catch {
			// The current window retains the selected mode.
		}
	}

	async function fullscreen(): Promise<void> {
		const element = app.value;
		if (!element) return;
		try {
			if (document.fullscreenElement === element) await document.exitFullscreen();
			else await element.requestFullscreen();
		} catch {
			if (!lifetime.aborted) report('DESKTOP_FULLSCREEN_UNAVAILABLE');
		}
	}

	function adjustFullscreen(): void {
		const visual = window.visualViewport;
		if (!app.value) return;
		const inset =
			nativeFullscreen.value && visual ? Math.max(0, window.innerHeight - visual.height - visual.offsetTop) : 0;
		app.value.style.setProperty('--desktop-inset', inset + 'px');
	}

	function fullscreenChanged(): void {
		const fullscreen = !!app.value && document.fullscreenElement === app.value;
		if (nativeFullscreen.value === fullscreen) return;
		nativeFullscreen.value = fullscreen;
		adjustFullscreen();
		toolbarShown.value = false;
	}

	function report(code: string, level: 'info' | 'warn' = code === 'DESKTOP_FILE_UPLOADED' ? 'info' : 'warn'): void {
		if (lifetime.aborted) return;
		props.context.app.log.report({
			code,
			level,
			userVisible: true,
		});
	}

	function focusRemote(event: Event): void {
		event.preventDefault();
		peer?.focus();
	}

	function pinToolbar(): void {
		toolbarPinned.value = !toolbarPinned.value;
		toolbarShown.value = !toolbarPinned.value;
		peer?.focus();
	}

	function closeToolbarIfIdle(controls: HTMLElement): void {
		if (!controls.hasAttribute('data-ui-tooltip-open') && !toolbar.value?.querySelector(':focus-visible'))
			toolbarShown.value = false;
	}

	function leaveToolbar(event: PointerEvent): void {
		if (event.pointerType === 'mouse') closeToolbarIfIdle(event.currentTarget as HTMLElement);
	}

	function toolbarTooltipChanged(event: Event): void {
		const controls = event.currentTarget as HTMLElement;
		if (!controls.matches(':hover')) closeToolbarIfIdle(controls);
	}

	function revealToolbar(event: MouseEvent): void {
		toolbarShown.value = true;
		if (event.detail === 0) {
			void nextTick(() => toolbar.value?.querySelector<HTMLButtonElement>('button')?.focus());
		}
	}

	function dismissToolbar(event: KeyboardEvent): void {
		if (toolbarFixed.value || hideToolbar.value) return;
		event.stopPropagation();
		toolbarShown.value = false;
		toolbarHandle.value?.focus();
	}

	function typeClipboardText(text: string): void {
		peer?.sendText(text);
	}

	watch(foreground, (active) => {
		if (lifetime.aborted) return;
		if (active) {
			void nextTick(syncDisplay);
			return;
		}
		if (document.activeElement instanceof HTMLElement && viewport.value?.contains(document.activeElement))
			document.activeElement.blur();
		releaseVirtualKeys();
	});

	watch(connections, (items) => {
		if (!connectionId.value || !catalog.value.loaded) return;
		const current = items.find(({ id }) => id === connectionId.value);
		if (!current) {
			stop();
			connectionId.value = '';
		} else if (pendingRevision.value !== undefined && current.updatedAt !== pendingRevision.value) {
			// Withdraw only this pending selection, including any certificate prompt.
			showFailure('DESKTOP_CONNECTION_CHANGED');
		}
	});

	onMounted(async () => {
		if (lifetime.aborted) return;
		document.addEventListener('fullscreenchange', fullscreenChanged, { signal: lifetime });
		window.visualViewport?.addEventListener('resize', adjustFullscreen, { signal: lifetime });
		window.visualViewport?.addEventListener('scroll', adjustFullscreen, { signal: lifetime });
		window.addEventListener('blur', releaseVirtualKeys, { signal: lifetime });
		window.addEventListener('pagehide', rememberDisplay, { signal: lifetime });
		const { log } = props.context.app;
		if (!catalog.value.loaded) void readWithRetry(log, lifetime, 'DESKTOP_CATALOG_UNAVAILABLE', loadCatalog);
		if (!props.credentials.loaded.value)
			void readWithRetry(log, lifetime, 'DESKTOP_CREDENTIALS_UNAVAILABLE', () =>
				props.credentials.refresh(lifetime),
			);
		void loadModes();
		await nextTick();
		if (!lifetime.aborted && viewport.value) {
			observer = new ResizeObserver(syncDisplay);
			observer.observe(viewport.value);
		}
	});

	// A closing window can stay mounted for its exit animation.
	lifetime.addEventListener(
		'abort',
		() => {
			observer?.disconnect();
			stop();
		},
		{ once: true },
	);
	onScopeDispose(() => component.abort());
</script>
<template>
	<section ref="app" class="remote-desktop-app">
		<div
			v-if="state === 'connected' && hasTouch && !keyboardOpen"
			class="remote-desktop-touch"
			role="group"
			:aria-label="t('controls')"
			:data-top="dockTop || undefined"
		>
			<UiButton
				appearance="ghost"
				icon-only
				:aria-label="t(dockTop ? 'moveBottom' : 'moveTop')"
				@click="dockTop = !dockTop"
				><ArrowDownUp :size="16"
			/></UiButton>
			<UiButton
				icon-only
				:appearance="touchMode === 'touchpad' ? 'soft' : 'ghost'"
				:tone="touchMode === 'touchpad' ? 'primary' : 'neutral'"
				:aria-label="t('touchpad')"
				:aria-pressed="touchMode === 'touchpad'"
				:title="t(touchMode === 'touchpad' ? 'switchToDirectTouch' : 'switchToTouchpad')"
				@click="toggleTouchMode"
			>
				<component :is="touchMode === 'touchpad' ? Touchpad : Pointer" :size="16" aria-hidden="true" />
			</UiButton>
			<UiButton
				icon-only
				appearance="ghost"
				:aria-label="t('keyboard')"
				@pointerdown.prevent
				@click="toggleKeyboard"
				><Keyboard :size="16"
			/></UiButton>
			<UiDropdownMenu :items="touchActions" @select="selectTouchAction">
				<UiButton icon-only appearance="ghost" :aria-label="t('more')"><Ellipsis :size="16" /></UiButton>
			</UiDropdownMenu>
		</div>
		<div
			v-if="state === 'connected' && !hasTouch"
			class="remote-desktop-controls"
			:data-expanded="!hideToolbar || undefined"
			data-ui-tooltip-region
			@pointerleave="leaveToolbar"
			@ui-tooltip-open-change="toolbarTooltipChanged"
			@keydown.esc="dismissToolbar"
		>
			<button
				v-if="!toolbarFixed"
				ref="toolbarHandle"
				type="button"
				class="remote-desktop-toolbar-handle"
				:aria-label="t('showToolbar')"
				:data-ui-tooltip="t('showToolbar')"
				:aria-expanded="!hideToolbar"
				@pointerenter="
					(event) => {
						if (event.pointerType === 'mouse') toolbarShown = true;
					}
				"
				@click="revealToolbar"
			/>
			<div
				ref="toolbar"
				class="remote-desktop-toolbar"
				:data-hidden="hideToolbar || undefined"
				:inert="hideToolbar"
			>
				<div class="remote-desktop-session" :title="activeSession?.name">
					<Monitor :size="16" aria-hidden="true" />
					<div class="remote-desktop-session__label">
						<strong>{{ activeSession?.name }}</strong>
						<span :title="sessionDetails">{{ sessionDetails }}</span>
					</div>
				</div>
				<div class="remote-desktop-actions">
					<UiButton
						v-if="fileClipboard"
						icon-only
						appearance="ghost"
						:aria-label="t('files.title')"
						:title="t('files.title')"
						@click="filesDialog = true"
					>
						<Clipboard :size="16" />
					</UiButton>
					<UiButton
						icon-only
						appearance="ghost"
						:aria-label="t('clipboard.title')"
						:title="t('clipboard.title')"
						@click="textDialog = true"
					>
						<ClipboardType :size="16" />
					</UiButton>
					<UiButton
						v-if="!nativeFullscreen"
						icon-only
						:appearance="toolbarPinned ? 'soft' : 'ghost'"
						:tone="toolbarPinned ? 'primary' : 'neutral'"
						:aria-label="t('pinToolbar')"
						:title="t(toolbarPinned ? 'unpinToolbar' : 'pinToolbar')"
						:aria-pressed="toolbarPinned"
						@click="pinToolbar"
					>
						<Pin :size="16" />
					</UiButton>
					<UiButton
						icon-only
						appearance="ghost"
						:aria-label="t(nativeFullscreen ? 'exitFullscreen' : 'fullscreen')"
						:title="t(nativeFullscreen ? 'exitFullscreen' : 'fullscreen')"
						@click="fullscreen"
					>
						<component :is="nativeFullscreen ? Minimize : Maximize" :size="16" />
					</UiButton>
					<UiButton
						class="remote-desktop-disconnect"
						icon-only
						appearance="ghost"
						tone="danger"
						:aria-label="t('disconnect')"
						:title="t('disconnect')"
						@click="stop()"
					>
						<Unplug :size="16" />
					</UiButton>
				</div>
			</div>
		</div>
		<div
			ref="viewport"
			class="remote-desktop-viewport"
			:data-setup="state !== 'connected' || undefined"
			@pointerdown="toolbarShown = false"
		>
			<textarea
				v-if="hasTouch"
				ref="mobileInput"
				class="remote-desktop-mobile-input"
				:aria-label="t('keyboardInput')"
				autocomplete="off"
				autocapitalize="off"
				enterkeyhint="enter"
				:spellcheck="false"
				tabindex="-1"
				@focus="keyboardFocused"
				@blur="keyboardBlurred"
			/>
			<div
				ref="screen"
				class="remote-desktop-screen"
				:style="keyboardRatio ? { '--desktop-ratio': keyboardRatio } : undefined"
				:data-keyboard="!!keyboardRatio || undefined"
			/>
			<UiTransition preset="fade" :appear="false">
				<div v-if="state !== 'connected'" class="remote-desktop-setup-frame">
					<section
						class="remote-desktop-setup"
						:aria-label="t('connection')"
						:aria-busy="!catalog.loaded && loadingCatalog"
					>
						<div class="remote-desktop-setup__toolbar">
							<UiInput
								v-model="search"
								type="search"
								:placeholder="t('search')"
								:aria-label="t('search')"
								:disabled="!connections.length || blocked"
							>
								<template #leading><Search :size="16" aria-hidden="true" /></template>
							</UiInput>
							<div class="remote-desktop-mode" role="group" :aria-label="t('mode')">
								<UiButton
									density="compact"
									:appearance="mode === 'guacamole' ? 'soft' : 'ghost'"
									:tone="mode === 'guacamole' ? 'primary' : 'neutral'"
									:aria-pressed="mode === 'guacamole'"
									:disabled="!guacamole || blocked"
									:title="guacamole === false ? t('errors.DESKTOP_GATEWAY_UNAVAILABLE') : undefined"
									@click="mode = 'guacamole'"
									><template v-if="guacamole === false" #leading
										><CircleOff
											:size="14"
											:aria-label="t('errors.DESKTOP_GATEWAY_UNAVAILABLE')" /></template
									>Guacd</UiButton
								>
								<UiButton
									density="compact"
									:appearance="mode === 'native' ? 'soft' : 'ghost'"
									:tone="mode === 'native' ? 'primary' : 'neutral'"
									:aria-pressed="mode === 'native'"
									:disabled="blocked"
									@click="mode = 'native'"
									>{{ t('native') }}</UiButton
								>
							</div>
							<UiButton
								v-if="connections.length"
								class="remote-desktop-add"
								appearance="soft"
								tone="primary"
								icon-only
								:aria-label="t('addConnection')"
								:disabled="blocked"
								@click="createOpen = true"
								><Plus :size="16"
							/></UiButton>
						</div>
						<div v-if="modeFailed" class="remote-desktop-gateway" role="status">
							<CircleAlert :size="16" aria-hidden="true" /><span>{{
								t('errors.DESKTOP_MODES_UNAVAILABLE')
							}}</span>
							<UiButton :loading="queryingModes" :disabled="blocked" @click="loadModes"
								><template #leading><RotateCw :size="14" /></template>{{ t('retry') }}</UiButton
							>
						</div>
						<ConnectionGroups
							v-show="groups.size"
							:groups="groups"
							:ungrouped="t('ungrouped')"
							:query="query"
							:format-count="n"
							:keep-open="connectingGroups"
							v-slot="{ tag }"
						>
							<div class="remote-desktop-targets">
								<UiActionCard
									v-for="connection in groups.get(tag)"
									:key="connection.id"
									class="remote-desktop-target"
									:data-protocol="connection.type"
									:label="
										t(
											pendingId === connection.id
												? 'cancelTarget'
												: needsPassword(connection)
													? 'targetIssue'
													: 'connectTarget',
											{ name: connection.name },
										)
									"
									:aria-busy="pendingId === connection.id || undefined"
									:disabled="!!certificate || (!!pendingId && pendingId !== connection.id)"
									@click="openConnection(connection)"
								>
									<span class="remote-desktop-target__icon">
										<component
											:is="connection.type === 'rdp' ? Monitor : PanelsTopLeft"
											:size="20"
											aria-hidden="true"
										/>
									</span>
									<span class="remote-desktop-target__body">
										<strong :title="connection.name">{{ connection.name }}</strong>
										<ConnectionEndpoint
											:host="displayHost(connection.host)"
											:port="connection.port"
										/>
									</span>
									<span class="remote-desktop-target__action" aria-hidden="true">
										<template v-if="pendingId === connection.id"
											><LoaderCircle class="desktop-connect-spinner" :size="16" />{{
												t('cancel')
											}}</template
										>
										<span
											v-else-if="needsPassword(connection)"
											class="remote-desktop-target__warning"
											>{{ t('editAuth') }}</span
										>
										<Zap v-else :size="16" />
									</span>
								</UiActionCard>
							</div>
						</ConnectionGroups>
						<UiEmptyState v-if="!groups.size && connections.length" :icon="Search" :title="t('noMatches')">
							<UiButton @click="search = ''">{{ t('clearSearch') }}</UiButton>
						</UiEmptyState>
						<UiLoadingTiles
							v-else-if="!connections.length && !catalog.loaded && loadingCatalog"
							class="remote-desktop-setup__loading"
							:label="t('loadingConnections')"
						/>
						<UiEmptyState
							v-else-if="catalog.loaded && !connections.length"
							:icon="Monitor"
							:title="t('empty')"
						>
							<UiButton tone="primary" appearance="soft" @click="createOpen = true">
								<template #leading><Plus :size="16" aria-hidden="true" /></template
								>{{ t('addConnection') }}
							</UiButton>
						</UiEmptyState>
					</section>
				</div>
			</UiTransition>
		</div>
		<div
			v-if="keyboardOpen && state === 'connected'"
			class="remote-desktop-keyboard"
			role="group"
			:aria-label="t('keyboardKeys')"
			@pointerdown.prevent
		>
			<div :key="String(extraKeys)" class="remote-desktop-keyboard__row">
				<UiButton
					v-for="key in extraKeys ? virtualModifiers.slice(1) : virtualModifiers.slice(0, 1)"
					:key="key.code"
					:aria-pressed="heldModifiers.has(key.code)"
					:tone="heldModifiers.has(key.code) ? 'primary' : 'neutral'"
					:appearance="heldModifiers.has(key.code) ? 'soft' : 'ghost'"
					@click="toggleVirtualModifier(key)"
					>{{ key.label }}</UiButton
				>
				<UiButton
					v-for="key in extraKeys ? virtualKeys : commonKeys"
					:key="key.key"
					:aria-label="key.key"
					appearance="ghost"
					@click="pressVirtualKey(key.key)"
					>{{ key.label }}</UiButton
				>
				<UiButton v-if="!extraKeys" appearance="ghost" :aria-label="t('remotePaste')" @click="pasteOnRemote"
					>Ctrl+V</UiButton
				>
			</div>
			<UiButton
				icon-only
				:appearance="extraKeys ? 'soft' : 'ghost'"
				:tone="extraKeys || heldModifiers.size ? 'primary' : 'neutral'"
				:aria-pressed="extraKeys"
				:aria-label="t('keyboardKeys')"
				@click="extraKeys = !extraKeys"
				><Ellipsis :size="16"
			/></UiButton>
			<UiButton icon-only appearance="ghost" :aria-label="t('hideKeyboard')" @click="toggleKeyboard"
				><KeyboardOff :size="16"
			/></UiButton>
		</div>
		<component
			:is="props.connections.editor"
			v-if="editing"
			:key="editing"
			:connection-id="editing"
			:view="view"
			:signal="lifetime"
			@finish="finishEditor"
		/>
		<CreateDesktopConnection
			v-if="createOpen"
			:connections="props.connections"
			:credentials="props.credentials"
			:signal="lifetime"
			:view="view"
			@close="createOpen = false"
			@failure="report"
		/>
		<TextClipboardDialog
			v-model:open="textDialog"
			:clipboard="textClipboard"
			:remote-text="remoteClipboardText"
			:send-text="typeClipboardText"
			:t="t"
			@report="report"
			@close-auto-focus="focusRemote"
		/>
		<FileClipboardDialog
			v-model:open="filesDialog"
			:clipboard="fileClipboard"
			:t="t"
			@report="report"
			@close-auto-focus="focusRemote"
		/>
		<RdpCertificateDialog :certificate="certificate" :t="t" @cancel="stop('idle')" @trust="trustCertificate" />
	</section>
</template>
