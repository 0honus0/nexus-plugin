<script setup lang="ts">
	import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, useId, watch } from 'vue';
	import {
		ChevronDown,
		Clipboard,
		ClipboardType,
		Keyboard,
		LoaderCircle,
		Maximize,
		Minimize,
		Monitor,
		Pin,
		Plug2,
		Pointer,
		Server,
		Touchpad,
		Unplug,
	} from '@lucide/vue';
	import { useI18n } from 'vue-i18n';
	import { z } from 'zod';
	import { PluginHttpError, type PluginWindowProps } from 'nexus-terminal/browser';
	import { UiButton, UiDialog, UiField, UiSelect } from 'nexus-terminal/browser/ui';
	import type { ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
	import {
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
	import { messages } from './messages';

	const props = defineProps<PluginWindowProps & { connections: ConnectionsClientApi; request?: { id: string } }>();
	const emit = defineEmits<{
		requestHandled: [request: { id: string }];
		targetChanged: [id: string | undefined];
	}>();
	const { t } = useI18n({ useScope: 'local', messages });
	const viewport = ref<HTMLElement>();
	const app = ref<HTMLElement>();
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
	const mode = ref<DesktopMode>('native');
	const resolution = ref('adaptive');
	const guacamole = ref(false);
	const modesReady = ref(false);
	const state = ref<RemoteDesktopState>('idle');
	const toolbarPinned = ref(true);
	const toolbarShown = ref(false);
	const nativeFullscreen = ref(false);
	const textDialog = ref(false);
	const remoteClipboardText = ref<string | null>(null);
	const textClipboard = shallowRef<RemoteDesktopPeer['textClipboard']>();
	const filesDialog = ref(false);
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
	const certificateChanged = computed(
		() =>
			!!certificate.value?.previousFingerprint &&
			certificate.value.previousFingerprint !== certificate.value.fingerprint,
	);
	const certificateFingerprints = computed(() => {
		const current = certificate.value;
		if (!current) return [];
		const fingerprints = [{ label: 'certificateFingerprint', octets: current.fingerprint.split(':') }];
		if (certificateChanged.value && current.previousFingerprint) {
			fingerprints.push({ label: 'previousFingerprint', octets: current.previousFingerprint.split(':') });
		}
		return fingerprints;
	});
	let peer: RemoteDesktopPeer | undefined;
	let attempt: AbortController | undefined;
	let connectionTimer: ReturnType<typeof setTimeout> | undefined;
	let observer: ResizeObserver | undefined;

	const catalog = computed(() => {
		try {
			return {
				items: props.connections.catalog.value.connections.filter(({ type }) => type !== 'ssh'),
				loaded: props.connections.loaded.value,
			};
		} catch (cause) {
			if (!(cause instanceof Error) || !('code' in cause) || cause.code !== 'PLUGIN_SERVICE_EXPIRED') throw cause;
			return { items: [], loaded: false };
		}
	});
	const connections = computed(() => catalog.value.items);
	const selected = computed(() => connections.value.find(({ id }) => id === connectionId.value));
	const endpointId = useId();
	const selectedEndpoint = computed(() => {
		if (!selected.value) return '';
		const { host, port } = selected.value;
		return (host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host) + ':' + port;
	});
	const active = computed(() => state.value === 'connecting' || state.value === 'connected');
	const toolbarOverlays = computed(
		() => state.value === 'connected' && (nativeFullscreen.value || !toolbarPinned.value),
	);
	const hideToolbar = computed(
		() => toolbarOverlays.value && !toolbarShown.value && !textDialog.value && !filesDialog.value,
	);
	const connectionOptions = computed(() =>
		connections.value.map(({ id, name, type }) => ({ value: id, label: name + ' · ' + type.toUpperCase() })),
	);
	const modes = computed(() => [
		{ value: 'native', label: t('native') },
		...(guacamole.value ? [{ value: 'guacamole', label: t('guacamole') }] : []),
	]);
	const resolutions = computed(() => [
		{ value: 'adaptive', label: t('adaptive') },
		{ value: '1280x720', label: '1280 × 720' },
		{ value: '1920x1080', label: '1920 × 1080' },
	]);
	const sessionDetails = computed(() =>
		[
			touchMode.value === 'touchpad' && t('touchpadLabel'),
			selected.value?.type.toUpperCase(),
			modes.value.find(({ value }) => value === mode.value)?.label,
			resolutions.value.find(({ value }) => value === resolution.value)?.label,
		]
			.filter(Boolean)
			.join(' · '),
	);

	function display(): DesktopDisplay {
		const { clientWidth = 1280, clientHeight = 720 } = viewport.value ?? {};
		const [width, height] =
			resolution.value === 'adaptive' ? [clientWidth, clientHeight] : resolution.value.split('x').map(Number);
		return { width: Math.max(320, Math.min(3840, width)), height: Math.max(240, Math.min(2160, height)), dpi: 96 };
	}

	function stop(next: RemoteDesktopState = 'disconnected'): void {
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
		report(Object.hasOwn(messages.en.errors, code) ? code : 'DESKTOP_FAILED');
	}

	async function start(trust?: DesktopSessionInput['trust']): Promise<void> {
		if (!selected.value || props.view.signal.aborted) return;
		stop('connecting');
		const controller = new AbortController();
		attempt = controller;
		connectionTimer = setTimeout(() => {
			if (attempt === controller && state.value === 'connecting') showFailure('DESKTOP_CONNECT_TIMEOUT');
		}, 25_000);
		const signal = AbortSignal.any([props.view.signal, controller.signal]);
		const requested = display();
		const chosen = selected.value;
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
				fillViewport: chosen.type === 'rdp' && resolution.value === 'adaptive',
				touchMode: touchMode.value,
				mobileInput: mobileInput.value ?? null,

				onClipboard(text) {
					if (!signal.aborted) remoteClipboardText.value = text;
				},

				ownsSystemClipboard() {
					const window = props.view.state.value;
					return !signal.aborted && window.focused && window.mode !== 'minimized' && document.hasFocus();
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
					if (next === 'connected') peer?.focus();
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
		void start({ host, port, fingerprint, previousFingerprint, permanent });
	}

	function openManager(): void {
		props.connections.openManager();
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
		if (fullscreen) toolbarShown.value = false;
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
		toolbarShown.value = toolbarPinned.value;
		peer?.focus();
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
			if (request.id === connectionId.value && (active.value || certificate.value)) return;
			connectionId.value = request.id;
			void start();
		},
		{ immediate: true, flush: 'post' },
	);

	watch(
		connections,
		(items) => {
			if (!connectionId.value) connectionId.value = items[0]?.id ?? '';
			else if (!items.some(({ id }) => id === connectionId.value) && catalog.value.loaded) {
				if (active.value) stop();
				connectionId.value = items[0]?.id ?? '';
			}
		},
		{ immediate: true },
	);

	onMounted(async () => {
		document.addEventListener('fullscreenchange', fullscreenChanged);
		window.addEventListener('blur', releaseVirtualKeys);
		void props.connections.refresh(props.view.signal).catch(() => undefined);
		void props.context.app.http
			.json('/modes', z.strictObject({ guacamole: z.boolean() }), { signal: props.view.signal })
			.then((result) => {
				if (!props.view.signal.aborted) {
					guacamole.value = result.guacamole;
					if (result.guacamole && !attempt) mode.value = 'guacamole';
				}
			})
			.catch(() => undefined)
			.finally(() => {
				if (!props.view.signal.aborted) modesReady.value = true;
			});
		await nextTick();
		if (!props.view.signal.aborted && viewport.value) {
			observer = new ResizeObserver(([entry]) => {
				if (entry.contentRect.width && entry.contentRect.height) peer?.resize(display());
			});
			observer.observe(viewport.value);
		}
	});

	onScopeDispose(() => {
		document.removeEventListener('fullscreenchange', fullscreenChanged);
		window.removeEventListener('blur', releaseVirtualKeys);
		observer?.disconnect();
		stop();
	});
</script>
<template>
	<section ref="app" class="remote-desktop-app" :data-toolbar-overlay="toolbarOverlays || undefined">
		<div
			v-if="state === 'connected'"
			class="remote-desktop-controls"
			:data-expanded="(toolbarOverlays && !hideToolbar) || undefined"
			@pointerleave="
				(event) => {
					if (event.pointerType === 'mouse') toolbarShown = false;
				}
			"
		>
			<button
				v-if="toolbarOverlays"
				type="button"
				class="remote-desktop-toolbar-handle"
				:aria-label="t('showToolbar')"
				:aria-expanded="!hideToolbar"
				@pointerenter="
					(event) => {
						if (event.pointerType === 'mouse') toolbarShown = true;
					}
				"
				@click="toolbarShown = !toolbarShown"
			>
				<ChevronDown :size="12" aria-hidden="true" />
			</button>
			<div class="remote-desktop-toolbar" :data-hidden="hideToolbar || undefined" :inert="hideToolbar">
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
			<div v-if="state !== 'connected'" class="remote-desktop-setup-frame">
				<form
					class="remote-desktop-setup"
					:data-empty="!connections.length || undefined"
					@submit.prevent="start()"
				>
					<header class="remote-desktop-setup__heading">
						<span class="remote-desktop-setup__icon"><Monitor :size="23" aria-hidden="true" /></span>
						<h2>{{ t(connections.length ? 'setup' : 'empty') }}</h2>
					</header>
					<template v-if="connections.length">
						<div class="remote-desktop-setup__target">
							<UiField :label="t('connection')" v-slot="{ id }">
								<UiSelect
									:id="id"
									v-model="connectionId"
									:options="connectionOptions"
									:placeholder="t('choose')"
									:disabled="active"
									:aria-describedby="selectedEndpoint ? endpointId : undefined"
								/>
							</UiField>
							<p v-if="selectedEndpoint" :id="endpointId" class="remote-desktop-setup__endpoint">
								<Server :size="15" aria-hidden="true" />
								<span>{{ selectedEndpoint }}</span>
							</p>
						</div>
						<div class="remote-desktop-setup__options">
							<UiField :label="t('mode')" v-slot="{ id }">
								<UiSelect :id="id" v-model="mode" :options="modes" :disabled="active" />
							</UiField>
							<UiField :label="t('resolution')" v-slot="{ id }">
								<UiSelect :id="id" v-model="resolution" :options="resolutions" :disabled="active" />
							</UiField>
						</div>
					</template>
					<div class="remote-desktop-setup__footer">
						<UiButton
							v-if="connections.length"
							class="remote-desktop-setup__primary"
							:type="state === 'connecting' ? 'button' : 'submit'"
							tone="primary"
							appearance="solid"
							:disabled="!selected && state !== 'connecting'"
							:aria-description="state === 'connecting' ? t('connecting') : undefined"
							@click="state === 'connecting' && stop('idle')"
						>
							<template #leading>
								<LoaderCircle
									v-if="state === 'connecting'"
									class="desktop-connect-spinner"
									:size="16"
									aria-hidden="true"
								/>
								<Plug2 v-else :size="16" aria-hidden="true" />
							</template>
							{{ t(state === 'connecting' ? 'cancel' : 'connect') }}
						</UiButton>
						<UiButton v-else tone="primary" @click="openManager">{{ t('manage') }}</UiButton>
					</div>
				</form>
			</div>
		</div>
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
			:description="t(certificateChanged ? 'certificateChanged' : 'certificateVerify')"
			:resizable="false"
			:close-label="t('cancel')"
			@update:open="!$event && stop('idle')"
		>
			<div v-if="certificate" class="remote-desktop-certificate">
				<div class="remote-desktop-certificate__server">
					<Monitor :size="18" aria-hidden="true" />
					<strong>{{ certificate.host }}:{{ certificate.port }}</strong>
				</div>
				<dl v-if="certificate.subject || certificate.issuer" class="remote-desktop-certificate__identity">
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
				<div
					v-for="{ label, octets } in certificateFingerprints"
					:key="label"
					class="remote-desktop-certificate__fingerprint"
				>
					<span>{{ t(label) }}</span>
					<code
						><span v-for="(octet, index) in octets" :key="index">{{
							octet + (index < octets.length - 1 ? ':' : '')
						}}</span></code
					>
				</div>
			</div>
			<template #footer>
				<div class="remote-desktop-certificate__actions">
					<UiButton appearance="ghost" @click="stop('idle')">{{ t('cancel') }}</UiButton>
					<UiButton @click="trustCertificate(false)">{{ t('accept') }}</UiButton>
					<UiButton tone="primary" appearance="solid" @click="trustCertificate(true)">{{
						t('acceptPermanently')
					}}</UiButton>
				</div>
			</template>
		</UiDialog>
	</section>
</template>
