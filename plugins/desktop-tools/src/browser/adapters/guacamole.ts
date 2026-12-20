import Guacamole from 'guacamole-common-js';
import type { DesktopDisplay, DesktopProtocol } from '../../shared/desktop-session';
import {
	RemoteDesktopFailure,
	type RemoteDesktopKey,
	type RemoteDesktopPeer,
	type RemoteDesktopPeerOptions,
	type RemoteTouchMode,
} from '../desktop-peer';
import { DesktopClipboard, DesktopClipboardError, MAX_CLIPBOARD_BYTES } from './desktop-clipboard';
import { desktopKeysym, textKeysym } from './desktop-keyboard';
import { attachMobileInput } from './desktop-mobile-input';
import { DesktopTouch } from './desktop-touch';

export class GuacamoleDesktop implements RemoteDesktopPeer {
	readonly element = document.createElement('div');
	readonly textClipboard: DesktopClipboard;
	private closed = false;
	private connected = false;
	private ready = false;
	private sizeTimer: ReturnType<typeof setTimeout> | undefined;
	private scaleX = 1;
	private scaleY = 1;

	private readonly release = () => this.keyboard.reset();

	private readonly tunnel;
	private readonly client;
	private readonly display;
	private readonly surface: HTMLElement;
	private size: DesktopDisplay;
	private touchMode: RemoteTouchMode;
	private readonly keyboard;
	private readonly detachMobileInput: () => void;
	private readonly touch?: DesktopTouch;
	private readonly observer: ResizeObserver;
	private started = false;

	constructor(
		private readonly options: RemoteDesktopPeerOptions,
		url: string,
		private readonly protocol: DesktopProtocol,
		initial: DesktopDisplay,
	) {
		this.element.className = 'remote-desktop-guacamole';
		this.element.tabIndex = 0;
		this.tunnel = new Guacamole.WebSocketTunnel(url);
		this.client = new Guacamole.Client(this.tunnel);
		this.textClipboard = new DesktopClipboard(this.element, {
			send: (text) => {
				if (this.closed || !this.connected)
					throw new RemoteDesktopFailure('remote_unavailable', 'not_dispatched');
				// guacd's VNC clipboard encoding defaults to ISO-8859-1.
				if (this.protocol === 'vnc' && /[^\u0000-\u00ff]/u.test(text))
					throw new DesktopClipboardError('encoding');
				const writer = new Guacamole.StringWriter(this.client.createClipboardStream('text/plain'));
				writer.sendText(text);
				writer.sendEnd();
			},

			onReceive: this.options.onClipboard,
			ownsSystemClipboard: this.options.ownsSystemClipboard,
			onFailure: this.options.onFailure,
		});
		this.client.onclipboard = (stream, mimeType) => {
			if (!/^text\/plain(?:\s*;|$)/iu.test(mimeType)) {
				stream.sendAck('Only plain text is supported', 0x030f);
				return;
			}
			const reader = new Guacamole.ArrayBufferReader(stream);
			const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
			let bytes = 0;
			let text = '';
			reader.ondata = (data) => {
				bytes += data.byteLength;
				if (bytes <= MAX_CLIPBOARD_BYTES) {
					text += decoder.decode(data, { stream: true });
				} else {
					text = '';
					reader.ondata = null;
					stream.sendAck('Clipboard exceeds the size limit', 0x0300);
				}
			};
			reader.onend = () => {
				if (bytes <= MAX_CLIPBOARD_BYTES) this.textClipboard.receive(text + decoder.decode());
			};
		};
		this.display = this.client.getDisplay();
		this.surface = this.display.getElement();
		if (this.options.fillViewport) {
			this.element.dataset.fill = '';
			Object.assign(this.surface.style, {
				position: 'absolute',
				top: '0',
				left: '0',
				transformOrigin: 'top left',
			});
		}
		this.element.append(this.surface);
		this.size = initial;
		this.touchMode = this.options.touchMode;
		this.keyboard = new Guacamole.Keyboard(this.element);
		this.keyboard.onkeydown = (key) => {
			if (!this.closed) this.client.sendKeyEvent(1, key);
			return false;
		};
		this.keyboard.onkeyup = (key) => {
			if (!this.closed) this.client.sendKeyEvent(0, key);
		};
		this.detachMobileInput = attachMobileInput(
			this.options.mobileInput,
			(text) => {
				if (!this.options.sendModifiedText(text)) this.sendText(text);
			},
			this.sendKey,
			() => !this.closed && this.ready && this.connected,
		);
		this.element.addEventListener('blur', this.release);
		window.addEventListener('blur', this.release);
		const inputSurface = this.options.fillViewport ? this.element : this.surface;
		const mouse = new Guacamole.Mouse(inputSurface);
		this.touch = this.options.hasTouch
			? new DesktopTouch(this.element, inputSurface, this.touchMode, () => {
					if (this.touchMode === 'touchpad') this.display.showCursor(true);
				})
			: undefined;
		mouse.onEach(['mousedown', 'mousemove', 'mouseup'], ({ state }) => {
			if (this.closed) return;
			if (
				(state.left || state.middle || state.right) &&
				(!this.options.mobileInput || document.activeElement !== this.options.mobileInput)
			)
				this.element.focus({ preventScroll: true });
			if (this.options.fillViewport) {
				const x = Math.max(0, Math.min(this.display.getWidth() - 1, state.x / this.scaleX));
				const y = Math.max(0, Math.min(this.display.getHeight() - 1, state.y / this.scaleY));
				this.client.sendMouseState({ ...state, x, y }, false);
			} else this.client.sendMouseState(state, true);
		});
		this.observer = new ResizeObserver(this.fit);
		this.observer.observe(this.element);
		this.display.onresize = this.fit;
		this.client.onerror = this.tunnel.onerror = () => this.finish(true);
		this.tunnel.onstatechange = (state) => {
			if (state === Guacamole.Tunnel.State.CLOSED) this.finish(!this.ready);
		};
		this.client.onstatechange = (state) => {
			if (this.closed) return;
			if (state === Guacamole.Client.State.CONNECTED) {
				this.connected = true;
				this.fit();
			}
			if (state === Guacamole.Client.State.DISCONNECTED) this.finish(!this.ready);
		};
	}

	connect(query: string): void {
		if (this.started || this.closed) throw new RemoteDesktopFailure('conflict', 'not_dispatched');
		this.started = true;
		try {
			this.client.connect(query);
		} catch (cause) {
			this.close();
			throw cause;
		}
	}

	private readonly fit = (): void => {
		const width = this.display.getWidth();
		const height = this.display.getHeight();
		if (this.closed || !width || !height || !this.element.clientWidth || !this.element.clientHeight) return;
		this.scaleX = this.element.clientWidth / width;
		this.scaleY = this.element.clientHeight / height;
		this.display.scale(this.options.fillViewport ? this.scaleX : Math.min(this.scaleX, this.scaleY));
		if (this.options.fillViewport) this.surface.style.transform = `scaleY(${this.scaleY / this.scaleX})`;
		if (this.connected && !this.ready) {
			this.ready = true;
			this.options.onState('connected');
		}
	};

	private finish(failed: boolean): void {
		if (this.closed) return;
		this.close();
		if (failed) this.options.onFailure(new RemoteDesktopFailure('remote_unavailable', 'unknown'));
		else this.options.onState('disconnected');
	}

	close(): void {
		if (this.closed) return;
		this.tunnel.onstatechange = this.client.onstatechange = null;
		this.tunnel.onerror = this.client.onerror = null;
		this.release();
		this.touch?.close();
		this.detachMobileInput();
		this.closed = true;
		this.client.onclipboard = null;
		this.textClipboard.close();
		clearTimeout(this.sizeTimer);
		window.removeEventListener('blur', this.release);
		this.element.removeEventListener('blur', this.release);
		this.observer.disconnect();
		this.display.onresize = null;
		this.keyboard.onkeydown = null;
		this.keyboard.onkeyup = null;
		this.client.disconnect();
	}

	resize(next: DesktopDisplay) {
		this.fit();
		if (this.protocol !== 'rdp' || (next.width === this.size.width && next.height === this.size.height)) return;
		this.size = next;
		clearTimeout(this.sizeTimer);
		this.sizeTimer = setTimeout(() => {
			if (this.connected && !this.closed) this.client.sendSize(this.size.width, this.size.height);
		}, 180);
	}

	focus() {
		this.element.focus({ preventScroll: true });
	}

	fitScreen(): void {
		this.touch?.fit();
	}

	setTouchMode(mode: RemoteDesktopPeerOptions['touchMode']) {
		this.touch?.setMode(mode);
		this.touchMode = mode;
	}

	sendText(text: string) {
		if (this.closed || !this.ready || !this.connected) return;
		if (new TextEncoder().encode(text).byteLength > 65536)
			throw new RemoteDesktopFailure('input_failed', 'not_dispatched');
		for (const character of text) {
			const key = textKeysym(character);
			this.client.sendKeyEvent(1, key);
			this.client.sendKeyEvent(0, key);
		}
	}

	readonly sendKey = ({ key, code }: RemoteDesktopKey, down: boolean): boolean => {
		const keysym = desktopKeysym(key, code);
		if (!keysym || this.closed || !this.ready || !this.connected) return false;
		this.client.sendKeyEvent(down ? 1 : 0, keysym);
		return true;
	};
}
