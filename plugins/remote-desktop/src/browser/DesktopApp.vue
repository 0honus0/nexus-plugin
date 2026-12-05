<script setup lang="ts">
	import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, useId, watch } from 'vue';
	import { useStorage } from '@vueuse/core';
	import {
		ChevronDown,
		CircleAlert,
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
		RefreshCw,
		Search,
		Touchpad,
		Unplug,
		Zap,
	} from '@lucide/vue';
	import { useI18n } from 'vue-i18n';
	import { z } from 'zod';
	import { PluginHttpError, type PluginWindowProps } from 'nexus-terminal/browser';
	import {
		UiActionCard,
		UiButton,
		UiDialog,
		UiEmptyState,
		UiInput,
		UiLoadingTiles,
		UiTransition,
	} from 'nexus-terminal/browser/ui';
	import type { Connection, ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
	import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
	import ConnectionGroups from '../../../../shared/browser/connections/ConnectionGroups.vue';
	import FingerprintRows from '../../../../shared/browser/connections/FingerprintRows.vue';
	import { groupConnections } from '../../../../shared/browser/connections/group-connections.mjs';
	import {
		DesktopDisplaySchema,
		DesktopSessionResponseSchema,
		type DesktopDisplay,
		type DesktopMode,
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
	import TextClipboardDialog from './TextClipboardDialog.vue';
	import CreateDesktopConnection from './CreateDesktopConnection.vue';
	import { messages } from './messages';

	const props = defineProps<
		PluginWindowProps & {
			connections: ConnectionsClientApi;
			credentials: CredentialsClientApi;
			request?: { id: string };
		}
	>();
	const emit = defineEmits<{
		requestHandled: [request: { id: string }];
		targetChanged: [id: string | undefined];
		creationChanged: [open: boolean];
	}>();
	const { t, n } = useI18n({ useScope: 'local', messages });
	const viewport = ref<HTMLElement>();
	const app = ref<HTMLElement>();
	const toolbar = ref<HTMLElement>();
	const toolbarHandle = ref<HTMLButtonElement>();
	const mobileInput = ref<HTMLTextAreaElement>();
	const keyboardOpen = ref(false);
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
	const createOpen = ref(false);
	watch(createOpen, (open) => emit('creationChanged', open), { flush: 'sync' });
	const mode = ref<DesktopMode>('native');
	const search = ref('');
	const query = computed(() => search.value.trim().toLocaleLowerCase());
	const guacamole = ref(false);
	const modesReady = ref(false);
	const loadingCatalog = ref(false);
	const state = ref<RemoteDesktopState>('idle');
	const toolbarPinned = useStorage('nexus.remote-desktop.toolbar-pinned', false, undefined, {
		onError: () => undefined,
	});
	const toolbarShown = ref(false);
	const nativeFullscreen = ref(false);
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
	const virtualKeys = [
		{ label: 'Esc', key: 'Escape' },
		{ label: 'Tab', key: 'Tab' },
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
	type Certificate = Extract<z.infer<typeof DesktopSessionResponseSchema>['result'], { kind: 'certificate' }>;
	const certificate = ref<Certificate>();
	const certificateWarningId = useId();
	const certificateEndpoint = computed(() => {
		if (!certificate.value) return '';
		const { host, port } = certificate.value;
		return `${displayHost(host)}:${port}`;
	});
	const certificateChanged = computed(
		() =>
			!!certificate.value?.previousFingerprint &&
			certificate.value.previousFingerprint !== certificate.value.fingerprint,
	);
	const certificateFingerprints = computed(() => {
		const current = certificate.value;
		if (!current) return [];
		const fingerprints = [{ label: t('certificateFingerprint'), value: current.fingerprint }];
		if (certificateChanged.value && current.previousFingerprint) {
			fingerprints.push({ label: t('previousFingerprint'), value: current.previousFingerprint });
		}
		return fingerprints;
	});
	let peer: RemoteDesktopPeer | undefined;
	let attempt: AbortController | undefined;
	let connectionTimer: ReturnType<typeof setTimeout> | undefined;
	let displayTimer: ReturnType<typeof setTimeout> | undefined;
	let windowDisplay: DesktopDisplay | undefined;
	let observer: ResizeObserver | undefined;

	const catalog = computed(() => {
		try {
			const { connections } = props.connections.catalog.value;
			return {
				items: connections.filter(({ type }) => type !== 'ssh'),
				loaded: props.connections.loaded.value,
			};
		} catch (cause) {
			if (!(cause instanceof Error) || !('code' in cause) || cause.code !== 'PLUGIN_SERVICE_EXPIRED') throw cause;
			return { items: [], loaded: false };
		}
	});
	const connections = computed(() => catalog.value.items);
	const keyCredentials = computed(
		() => new Set(props.credentials.items.value.filter(({ type }) => type === 'privateKey').map(({ id }) => id)),
	);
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
		() =>
			!toolbarFixed.value &&
			!toolbarShown.value &&
			!textDialog.value &&
			!filesDialog.value &&
			!keyboardOpen.value,
	);
	const sessionDetails = computed(() => {
		const display = sessionDisplay.value;
		const engine = mode.value === 'guacamole' ? 'Guacd' : selected.value?.type === 'vnc' ? 'noVNC' : 'IronRDP';
		return [
			touchMode.value === 'touchpad' && t('touchpadLabel'),
			selected.value?.type.toUpperCase(),
			engine,
			display && `${display.width} × ${display.height}`,
		]
			.filter(Boolean)
			.join(' · ');
	});

	function displayHost(host: string): string {
		return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
	}

	function needsPassword({ type, credentialId }: Connection): boolean {
		return credentialId ? keyCredentials.value.has(credentialId) : type === 'rdp';
	}

	async function refreshCatalog(): Promise<void> {
		const { signal } = props.view;
		if (loadingCatalog.value || signal.aborted) return;
		loadingCatalog.value = true;
		try {
			await props.connections.refresh(signal);
		} catch {
			report('DESKTOP_CATALOG_UNAVAILABLE');
		} finally {
			if (!signal.aborted) loadingCatalog.value = false;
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
		if (!peer || state.value !== 'connected') return;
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
		sessionDisplay.value = undefined;
		clearTimeout(connectionTimer);
		attempt?.abort();
		attempt = undefined;
		mobileInput.value?.blur();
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
		emit('targetChanged', undefined);
		if (document.fullscreenElement === app.value) void document.exitFullscreen().catch(() => undefined);
	}

	function showFailure(code: string): void {
		stop('error');
		report(code);
	}

	async function start(id: string, trust?: DesktopSessionInput['trust']): Promise<void> {
		const chosen = connections.value.find((connection) => connection.id === id);
		if (!chosen || props.view.signal.aborted) return;
		if (!trust && needsPassword(chosen)) {
			report('DESKTOP_PASSWORD_REQUIRED');
			return;
		}
		stop('connecting');
		connectionId.value = id;
		const controller = new AbortController();
		attempt = controller;
		connectionTimer = setTimeout(() => {
			if (attempt === controller && state.value === 'connecting') showFailure('DESKTOP_CONNECT_TIMEOUT');
		}, 25_000);
		const signal = AbortSignal.any([props.view.signal, controller.signal]);
		const requested = initialDisplay(id);
		sessionDisplay.value = requested;
		emit('targetChanged', chosen.id);
		try {
			const { result } = await props.context.app.http.json('/sessions', DesktopSessionResponseSchema, {
				method: 'POST',
				cache: 'no-store',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ connectionId: chosen.id, mode: mode.value, display: requested, trust }),
				signal,
			});
			if (signal.aborted) return;
			if (result.kind === 'certificate') {
				clearTimeout(connectionTimer);
				state.value = 'idle';
				certificate.value = result;
				return;
			}
			const url = props.context.app.ws.url('/desktop');
			const query = new URLSearchParams({ ticket: result.ticket }).toString();
			const options: RemoteDesktopPeerOptions = {
				hasTouch,
				fillViewport: chosen.type === 'rdp',
				touchMode: touchMode.value,
				mobileInput: mobileInput.value ?? null,

				onClipboard(text) {
					if (!signal.aborted) remoteClipboardText.value = text;
				},

				ownsSystemClipboard() {
					if (signal.aborted) return false;
					const window = props.view.state.value;
					return window.focused && window.mode !== 'minimized' && document.hasFocus();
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
						syncDisplay();
						peer?.focus();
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
				if (chosen.type === 'ssh') return showFailure('DESKTOP_PROTOCOL_UNSUPPORTED');
				const gateway = new GuacamoleDesktop(options, url, chosen.type, requested);
				peer = gateway;
				textClipboard.value = gateway.textClipboard;
				viewport.value?.append(gateway.element);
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
				viewport.value?.append(native.element);
				native.connect({ ...result, socketUrl: url + '?' + query }, requested);
			}
		} catch (cause) {
			if (signal.aborted) return;
			showFailure(cause instanceof PluginHttpError ? cause.code : 'DESKTOP_FAILED');
		}
	}

	function trustCertificate(permanent: boolean): void {
		if (!certificate.value) return;
		const { host, port, fingerprint, previousFingerprint } = certificate.value;
		void start(connectionId.value, { host, port, fingerprint, previousFingerprint, permanent });
	}

	function openConnection(id: string): void {
		if (state.value === 'connecting' && id === connectionId.value) stop('idle');
		else if (modesReady.value && !certificate.value && state.value !== 'connecting') void start(id);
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

	function keyboardBlurred(): void {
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
			if (!props.view.signal.aborted) report('DESKTOP_FULLSCREEN_UNAVAILABLE');
		}
	}

	function fullscreenChanged(): void {
		const fullscreen = !!app.value && document.fullscreenElement === app.value;
		if (nativeFullscreen.value === fullscreen) return;
		nativeFullscreen.value = fullscreen;
		toolbarShown.value = false;
	}

	function report(code: string, level: 'info' | 'warn' = code === 'DESKTOP_FILE_UPLOADED' ? 'info' : 'warn'): void {
		if (props.view.signal.aborted) return;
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

	function leaveToolbar(event: PointerEvent): void {
		if (event.pointerType === 'mouse' && !toolbar.value?.querySelector(':focus-visible'))
			toolbarShown.value = false;
	}

	function revealToolbar(event: MouseEvent): void {
		toolbarShown.value = !(event instanceof PointerEvent) || event.pointerType !== 'touch' || hideToolbar.value;
		if (event.detail === 0 && toolbarShown.value) {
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

	watch(
		[() => props.request, catalog, modesReady, viewport],
		([request, catalog, ready, surface]) => {
			if (!request || !ready || !surface || props.view.signal.aborted) return;
			if (!catalog.items.some(({ id }) => id === request.id)) {
				if (!catalog.loaded) return;
				emit('requestHandled', request);
				showFailure('DESKTOP_CONNECTION_NOT_FOUND');
				return;
			}
			emit('requestHandled', request);
			if (request.id === connectionId.value && (attempt || certificate.value)) return;
			void start(request.id);
		},
		{ immediate: true, flush: 'post' },
	);

	watch(connections, (items) => {
		if (connectionId.value && catalog.value.loaded && !items.some(({ id }) => id === connectionId.value)) {
			stop();
			connectionId.value = '';
		}
	});

	onMounted(async () => {
		document.addEventListener('fullscreenchange', fullscreenChanged);
		window.addEventListener('blur', releaseVirtualKeys);
		window.addEventListener('pagehide', rememberDisplay);
		void refreshCatalog();
		if (!props.credentials.loaded.value) void props.credentials.refresh(props.view.signal).catch(() => undefined);
		void props.context.app.http
			.json('/modes', z.strictObject({ guacamole: z.boolean() }), { signal: props.view.signal })
			.then((result) => {
				if (!props.view.signal.aborted) guacamole.value = result.guacamole;
			})
			.catch(() => undefined)
			.finally(() => {
				if (!props.view.signal.aborted) modesReady.value = true;
			});
		await nextTick();
		if (!props.view.signal.aborted && viewport.value) {
			observer = new ResizeObserver(syncDisplay);
			observer.observe(viewport.value);
		}
	});

	onScopeDispose(() => {
		document.removeEventListener('fullscreenchange', fullscreenChanged);
		window.removeEventListener('blur', releaseVirtualKeys);
		window.removeEventListener('pagehide', rememberDisplay);
		observer?.disconnect();
		stop();
	});
</script>
<template>
	<section ref="app" class="remote-desktop-app">
		<div
			v-if="state === 'connected'"
			class="remote-desktop-controls"
			:data-expanded="!hideToolbar || undefined"
			@pointerleave="leaveToolbar"
			@keydown.esc="dismissToolbar"
		>
			<button
				v-if="!toolbarFixed"
				ref="toolbarHandle"
				type="button"
				class="remote-desktop-toolbar-handle"
				:aria-label="t('showToolbar')"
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
				<div class="remote-desktop-session" :title="selected?.name">
					<Monitor :size="17" aria-hidden="true" />
					<div class="remote-desktop-session__label">
						<strong>{{ selected?.name }}</strong>
						<span :title="sessionDetails">{{ sessionDetails }}</span>
					</div>
				</div>
				<div class="remote-desktop-actions">
					<UiButton
						v-if="hasTouch"
						icon-only
						:appearance="touchMode === 'touchpad' ? 'soft' : 'ghost'"
						:tone="touchMode === 'touchpad' ? 'primary' : 'neutral'"
						:aria-label="t('touchpad')"
						:aria-pressed="touchMode === 'touchpad'"
						:title="t(touchMode === 'touchpad' ? 'switchToDirectTouch' : 'switchToTouchpad')"
						@pointerdown.prevent
						@click="toggleTouchMode"
					>
						<component :is="touchMode === 'touchpad' ? Touchpad : Pointer" :size="17" aria-hidden="true" />
					</UiButton>
					<UiButton
						v-if="hasTouch"
						icon-only
						appearance="ghost"
						:aria-label="t('keyboard')"
						:aria-pressed="keyboardOpen"
						@pointerdown.prevent
						@click="toggleKeyboard"
						><Keyboard :size="17"
					/></UiButton>
					<UiButton
						v-if="fileClipboard"
						icon-only
						appearance="ghost"
						:aria-label="t('files.title')"
						:title="t('files.title')"
						@click="filesDialog = true"
					>
						<Clipboard :size="17" />
					</UiButton>
					<UiButton
						icon-only
						appearance="ghost"
						:aria-label="t('clipboard.title')"
						:title="t('clipboard.title')"
						@click="textDialog = true"
					>
						<ClipboardType :size="17" />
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
						<Pin :size="17" />
					</UiButton>
					<UiButton
						icon-only
						appearance="ghost"
						:aria-label="t(nativeFullscreen ? 'exitFullscreen' : 'fullscreen')"
						:title="t(nativeFullscreen ? 'exitFullscreen' : 'fullscreen')"
						@click="fullscreen"
					>
						<component :is="nativeFullscreen ? Minimize : Maximize" :size="17" />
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
						<Unplug :size="17" />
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
				@focus="keyboardOpen = true"
				@blur="keyboardBlurred"
			/>
			<div
				v-if="keyboardOpen && state === 'connected'"
				class="remote-desktop-keyboard"
				role="group"
				:aria-label="t('keyboardKeys')"
			>
				<div class="remote-desktop-keyboard__row">
					<UiButton
						v-for="key in virtualModifiers"
						:key="key.code"
						:aria-pressed="heldModifiers.has(key.code)"
						:appearance="heldModifiers.has(key.code) ? 'soft' : 'ghost'"
						@pointerdown.prevent
						@click="toggleVirtualModifier(key)"
						>{{ key.label }}</UiButton
					>
					<UiButton
						appearance="ghost"
						:aria-label="t('remotePaste')"
						@pointerdown.prevent
						@click="pasteOnRemote"
					>
						Ctrl+V
					</UiButton>
				</div>
				<div class="remote-desktop-keyboard__row remote-desktop-keyboard__row--scroll">
					<UiButton
						v-for="key in virtualKeys"
						:key="key.key"
						:aria-label="key.key"
						appearance="ghost"
						@pointerdown.prevent
						@click="pressVirtualKey(key.key)"
						>{{ key.label }}</UiButton
					>
				</div>
			</div>
			<UiTransition preset="fade" :appear="false">
				<div v-if="state !== 'connected'" class="remote-desktop-setup-frame">
					<section class="remote-desktop-setup" :aria-label="t('connection')">
						<div class="remote-desktop-setup__toolbar">
							<UiInput
								v-model="search"
								type="search"
								:placeholder="t('search')"
								:aria-label="t('search')"
								:disabled="!connections.length || state === 'connecting' || !!certificate"
							>
								<template #leading><Search :size="16" aria-hidden="true" /></template>
								<template #trailing>
									<UiButton
										class="remote-desktop-setup__refresh"
										appearance="ghost"
										icon-only
										:aria-label="t('refreshConnections')"
										:title="t('refreshConnections')"
										:loading="loadingCatalog"
										loading-animation="icon"
										loading-focusable
										:disabled="state === 'connecting' || !!certificate"
										@click="refreshCatalog"
										><RefreshCw :size="15" aria-hidden="true"
									/></UiButton>
								</template>
							</UiInput>
							<div class="remote-desktop-mode" role="group" :aria-label="t('mode')">
								<UiButton
									density="compact"
									:appearance="mode === 'guacamole' ? 'soft' : 'ghost'"
									:tone="mode === 'guacamole' ? 'primary' : 'neutral'"
									:aria-pressed="mode === 'guacamole'"
									:disabled="!guacamole || state === 'connecting' || !!certificate"
									:title="
										!guacamole && modesReady ? t('errors.DESKTOP_GATEWAY_UNAVAILABLE') : undefined
									"
									@click="mode = 'guacamole'"
									>Guacd</UiButton
								>
								<UiButton
									density="compact"
									:appearance="mode === 'native' ? 'soft' : 'ghost'"
									:tone="mode === 'native' ? 'primary' : 'neutral'"
									:aria-pressed="mode === 'native'"
									:disabled="!modesReady || state === 'connecting' || !!certificate"
									@click="mode = 'native'"
									>Native</UiButton
								>
							</div>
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
											state === 'connecting' && connectionId === connection.id
												? 'cancelTarget'
												: needsPassword(connection)
													? 'targetIssue'
													: 'connectTarget',
											{ name: connection.name },
										)
									"
									:aria-busy="(state === 'connecting' && connectionId === connection.id) || undefined"
									:disabled="
										!modesReady ||
										!!certificate ||
										(state === 'connecting' && connectionId !== connection.id)
									"
									@click="openConnection(connection.id)"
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
										<span class="remote-desktop-target__metadata">
											<span class="remote-desktop-target__protocol">{{
												connection.type.toUpperCase()
											}}</span>
											<span
												class="remote-desktop-target__address"
												:title="displayHost(connection.host) + ':' + connection.port"
											>
												<span>{{ displayHost(connection.host) }}</span><span
													>:{{ connection.port }}</span
												>
											</span>
										</span>
									</span>
									<span class="remote-desktop-target__action" aria-hidden="true">
										<LoaderCircle
											v-if="state === 'connecting' && connectionId === connection.id"
											class="desktop-connect-spinner"
											:size="18"
										/>
										<CircleAlert
											v-else-if="needsPassword(connection)"
											class="remote-desktop-target__warning"
											:size="18"
										/>
										<Zap v-else :size="18" />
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
						<UiEmptyState v-else-if="!connections.length" :icon="Monitor" :title="t('empty')">
							<UiButton v-if="catalog.loaded" tone="primary" appearance="soft" @click="createOpen = true">
								<template #leading><Plus :size="16" aria-hidden="true" /></template
								>{{ t('addConnection') }}
							</UiButton>
						</UiEmptyState>
					</section>
				</div>
			</UiTransition>
		</div>
		<CreateDesktopConnection
			v-if="createOpen"
			:connections="props.connections"
			:credentials="props.credentials"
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
		<UiDialog
			:open="!!certificate"
			:title="t('certificate')"
			:description="certificateEndpoint"
			:aria-describedby="certificateChanged ? certificateWarningId : undefined"
			:resizable="false"
			:close-label="t('cancel')"
			class="fingerprint-dialog remote-desktop-certificate-dialog"
			@update:open="!$event && stop('idle')"
		>
			<div v-if="certificate" class="remote-desktop-certificate">
				<p v-if="certificateChanged" :id="certificateWarningId" class="remote-desktop-certificate__warning">
					{{ t('certificateChanged') }}
				</p>
				<FingerprintRows :rows="certificateFingerprints" split-octets />
				<details v-if="certificate.subject || certificate.issuer" class="remote-desktop-certificate__details">
					<summary>{{ t('certificateDetails') }}<ChevronDown :size="15" aria-hidden="true" /></summary>
					<dl class="remote-desktop-certificate__identity">
						<template v-if="certificate.subject">
							<dt>
								{{
									t(
										certificate.subject === certificate.issuer
											? 'certificateSubjectAndIssuer'
											: 'certificateSubject',
									)
								}}
							</dt>
							<dd>{{ certificate.subject }}</dd>
						</template>
						<template v-if="certificate.issuer && certificate.subject !== certificate.issuer">
							<dt>{{ t('certificateIssuer') }}</dt>
							<dd>{{ certificate.issuer }}</dd>
						</template>
					</dl>
				</details>
			</div>
			<template #footer>
				<UiButton class="remote-desktop-certificate__action" @click="stop('idle')">{{ t('cancel') }}</UiButton>
				<UiButton class="remote-desktop-certificate__action" @click="trustCertificate(true)">{{
					t('acceptPermanently')
				}}</UiButton>
				<UiButton
					class="remote-desktop-certificate__action"
					tone="primary"
					appearance="solid"
					@click="trustCertificate(false)"
					>{{ t('accept') }}</UiButton
				>
			</template>
		</UiDialog>
	</section>
</template>
