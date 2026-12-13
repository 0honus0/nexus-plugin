import RFB from '@novnc/novnc';
import { DesktopClipboard, DesktopClipboardError } from './desktop-clipboard';
import { desktopKeysym, textKeysym } from './desktop-keyboard';
import { attachMobileInput } from './desktop-mobile-input';
import { DesktopTouch } from './desktop-touch';
import {
	RemoteDesktopFailure,
	type NativeRemoteDesktopPeer,
	type RemoteDesktopPeerOptions,
	type RemoteDesktopKey,
	type RemoteDesktopSession,
	type RemoteTouchMode,
} from '../desktop-peer';

const extendedClipboardText = 1;
const extendedClipboardNotify = 1 << 27;

export class VncDesktop implements NativeRemoteDesktopPeer {
	readonly element = document.createElement('div');
	private client: RFB | null = null;
	private closed = false;
	private connected = false;
	private textInputActive = false;
	private touch: DesktopTouch | null = null;

	private readonly fail = (cause?: unknown) => {
		if (!this.closed) {
			this.options.onFailure(new RemoteDesktopFailure('remote_unavailable', 'unknown', { cause }));
		}
	};

	readonly sendText = (text: string) => {
		if (this.closed || !this.connected || !this.client) {
			return;
		}
		if (new TextEncoder().encode(text).byteLength > 65536) {
			throw new RemoteDesktopFailure('input_failed', 'not_dispatched');
		}
		for (const character of text) {
			this.client.sendKey(textKeysym(character), null);
		}
	};

	readonly sendKey = ({ key, code }: RemoteDesktopKey, down: boolean): boolean => {
		const keysym = desktopKeysym(key, code);
		if (!keysym || this.closed || !this.connected || !this.client) return false;
		this.client.sendKey(keysym, code, down);
		return true;
	};

	private readonly listeners: Array<() => void> = [];

	private readonly listen = (rfb: RFB, event: string, handler: EventListener) => {
		rfb.addEventListener(event, handler);
		this.listeners.push(() => rfb.removeEventListener(event, handler));
	};

	private readonly fullscreenPointer: HTMLSpanElement | null;
	private touchMode: RemoteTouchMode;
	readonly textClipboard: DesktopClipboard;
	private readonly detachMobileInput: () => void;

	constructor(private readonly options: RemoteDesktopPeerOptions) {
		this.element.style.width = '100%';
		this.element.style.height = '100%';
		this.fullscreenPointer = this.options.hasTouch ? document.createElement('span') : null;
		if (this.fullscreenPointer) {
			this.fullscreenPointer.className = 'remote-desktop-vnc-touch-pointer';
			this.fullscreenPointer.setAttribute('aria-hidden', 'true');
			this.element.style.position = 'relative';
			this.element.addEventListener('mousemove', (event) => {
				if (event.isTrusted) this.fullscreenPointer?.remove();
			});
		}
		this.touchMode = this.options.touchMode;
		this.textClipboard = new DesktopClipboard(this.element, {
			send: (text) => {
				if (this.closed || !this.connected || !this.client)
					throw new RemoteDesktopFailure('remote_unavailable', 'not_dispatched');
				// noVNC 1.7 chooses between Extended Clipboard and Latin-1 without reporting lossy conversion.
				const extended =
					this.client._clipboardServerCapabilitiesFormats[extendedClipboardText] &&
					this.client._clipboardServerCapabilitiesActions[extendedClipboardNotify];
				if (!extended && /[^\u0000-\u00ff]/u.test(text)) throw new DesktopClipboardError('encoding');
				this.client.clipboardPasteFrom(text);
			},

			onReceive: this.options.onClipboard,
			ownsSystemClipboard: this.options.ownsSystemClipboard,
			onFailure: this.options.onFailure,
		});
		this.detachMobileInput = attachMobileInput(
			this.options.mobileInput,
			(text) => {
				if (!this.options.sendModifiedText(text)) this.sendText(text);
			},
			this.sendKey,
			() => !this.textInputActive && !this.closed && this.connected,
		);
	}

	connect(session: RemoteDesktopSession): void {
		if (this.closed || this.client || session.protocol !== 'vnc') {
			throw new RemoteDesktopFailure('conflict', 'not_dispatched');
		}
		const rfb = new RFB(this.element, session.socketUrl, {
			credentials: { username: session.username, password: session.password },
		});
		this.client = rfb;
		rfb.scaleViewport = true;
		rfb.resizeSession = true;
		rfb.focusOnClick = !this.options.hasTouch;
		rfb.showDotCursor = this.options.hasTouch;
		this.listen(rfb, 'connect', () => {
			if (this.closed) {
				return;
			}
			this.connected = true;
			const canvas = this.element.querySelector('canvas');
			if (canvas && this.options.hasTouch) {
				this.touch = new DesktopTouch(
					this.element,
					canvas,
					this.touchMode,
					(clientX, clientY) => {
						if (!this.fullscreenPointer || this.touchMode !== 'touchpad') return;
						const rect = this.element.getBoundingClientRect();
						if (!rect.width || !rect.height) return;
						this.fullscreenPointer.style.left = `${((clientX - rect.left) / rect.width) * 100}%`;
						this.fullscreenPointer.style.top = `${((clientY - rect.top) / rect.height) * 100}%`;
						if (!this.fullscreenPointer.parentElement) this.element.append(this.fullscreenPointer);
					},
					(event) => {
						// Release through noVNC's window proxy; its canvas handler stops propagation.
						const captured = Reflect.get(document, 'captureElement') === canvas;
						const target = event.type === 'mouseup' && captured ? window : canvas;
						target.dispatchEvent(event);
					},
				);
			}
			this.options.onState('connected');
		});
		this.listen(rfb, 'disconnect', (event) => {
			if (this.closed) {
				return;
			}
			this.connected = false;
			this.touch?.close();
			this.touch = null;
			const detail: unknown = event instanceof CustomEvent ? event.detail : null;
			if (detail && typeof detail === 'object' && 'clean' in detail && detail.clean === true) {
				this.options.onState('disconnected');
			} else {
				this.fail();
			}
		});
		this.listen(rfb, 'securityfailure', () => this.fail());
		this.listen(rfb, 'credentialsrequired', () => this.fail());
		this.listen(rfb, 'clipboard', (event) => {
			const detail: unknown = event instanceof CustomEvent ? event.detail : null;
			if (detail && typeof detail === 'object' && 'text' in detail && typeof detail.text === 'string') {
				this.textClipboard.receive(detail.text);
			}
		});
	}

	resize() {
		if (this.client && this.connected && !this.closed) {
			this.client.resizeSession = true;
		}
	}

	focus() {
		if (!this.closed && this.connected) {
			this.client?.focus();
		}
	}

	suspendAutoResize(suspended: boolean): void {
		if (this.client && !this.closed) this.client.resizeSession = !suspended;
	}

	fitScreen(): void {
		this.touch?.fit();
	}

	setTouchMode(mode: RemoteTouchMode): void {
		this.touch?.setMode(mode);
		this.touchMode = mode;
		if (mode === 'direct') this.fullscreenPointer?.remove();
	}

	setTextInputActive(active: boolean): void {
		this.textInputActive = active;
		if (active) {
			this.client?.blur();
		}
	}

	close() {
		if (this.closed) {
			return;
		}
		this.detachMobileInput();
		this.closed = true;
		this.connected = false;
		for (const remove of this.listeners) {
			remove();
		}
		this.textClipboard.close();
		this.touch?.close();
		const original = this.client;
		this.client = null;
		try {
			original?.disconnect();
		} finally {
			this.element.remove();
		}
	}
}
