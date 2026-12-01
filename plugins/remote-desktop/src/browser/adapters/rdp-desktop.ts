import {
	Backend,
	init,
	displayControl,
	enableCredssp,
	outboundMessageSizeLimit,
} from '@devolutions/iron-remote-desktop-rdp';
import { remoteDesktopFrameMaxBytes } from '../../shared/desktop-session';
import { DesktopClipboard, DesktopClipboardError, MAX_CLIPBOARD_BYTES } from './desktop-clipboard';
import { DesktopTouch } from './desktop-touch';
import { DESKTOP_SCANCODES } from './desktop-keyboard';
import { attachMobileInput } from './desktop-mobile-input';
import { attachRdpFramePresenter } from './rdp-frame-presenter';
import { RdpKeyboardAnchor } from './rdp-keyboard-anchor';
import { RdpFileClipboard } from './rdp-file-clipboard';
import {
	RemoteDesktopFailure,
	type NativeRemoteDesktopPeer,
	type RemoteDesktopKey,
	type RemoteDesktopPeerOptions,
	type RemoteTouchMode,
	type RemoteDesktopSession,
	type RemoteDesktopDisplay,
} from '../desktop-peer';

type RdpSession = Awaited<ReturnType<InstanceType<typeof Backend.SessionBuilder>['connect']>>;

const POINTER_INTERVAL_MS = 16;
const RESIZE_QUIET_MS = 150;
// Allow surrogate-pair press/releases and a pointer within Fast-Path's 255-event count.
const TEXT_BATCH_CHARACTERS = 32;

let initialization: Promise<void> | null = null;

function initialize(): Promise<void> {
	initialization ??= init('off').catch((error: unknown) => {
		initialization = null;
		throw error;
	});
	return initialization;
}

export class RdpDesktop implements NativeRemoteDesktopPeer {
	readonly element = document.createElement('div');
	private readonly canvas = document.createElement('canvas');
	private session: RdpSession | null = null;
	private closed = false;
	private started = false;
	private textInputActive = false;
	private latestDisplay: RemoteDesktopDisplay | null = null;
	private requestedDisplay: RemoteDesktopDisplay | null = null;
	private readonly clipboardTasks = new Set<Promise<void>>();
	private readonly pressedKeys = new Set<number>();
	private readonly pressedButtons = new Set<number>();
	private lastClipboardText: string | null = null;
	private touch: DesktopTouch | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private pointerTimer: ReturnType<typeof setTimeout> | null = null;
	private pendingPointer: { x: number; y: number } | null = null;
	private resizeTimer: ReturnType<typeof setTimeout> | null = null;

	private readonly fail = (cause: unknown) => {
		if (!this.closed) {
			this.options.onFailure(new RemoteDesktopFailure('remote_unavailable', 'unknown', { cause }));
		}
	};

	private readonly inputFailure = (cause: unknown) => {
		if (!this.closed) {
			this.options.onFailure(new RemoteDesktopFailure('input_failed', 'unknown', { cause }));
		}
	};

	private readonly flushPointer = () => {
		if (this.pendingPointer) {
			this.apply(() => []);
		}
	};

	private readonly pasteRemote = () => {
		const holdingControl = this.pressedKeys.has(0x1d) || this.pressedKeys.has(0xe01d);
		const metaKeys = [0xe05b, 0xe05c].filter((code) => this.pressedKeys.has(code));
		this.apply(() => [
			...metaKeys.map((code) => Backend.DeviceEvent.keyReleased(code)),
			...(holdingControl ? [] : [Backend.DeviceEvent.keyPressed(0x1d)]),
			Backend.DeviceEvent.keyPressed(0x2f),
			Backend.DeviceEvent.keyReleased(0x2f),
			...(holdingControl ? [] : [Backend.DeviceEvent.keyReleased(0x1d)]),
			...metaKeys.map((code) => Backend.DeviceEvent.keyPressed(code)),
		]);
	};

	private readonly paste = (event: ClipboardEvent) => {
		if (this.closed || !this.session || this.textInputActive || !event.clipboardData) return;
		event.preventDefault();
		event.stopPropagation();
		const files = Array.from(event.clipboardData.files);
		const text = event.clipboardData.getData('text/plain');
		if (files.length) {
			void this.fileClipboard.upload(files, true).catch(this.inputFailure);
		} else if (
			this.fileClipboard.hasFiles() &&
			(!text || text === this.lastClipboardText || this.fileClipboard.isUploading())
		) {
			this.pasteRemote();
		} else if (event.clipboardData.types.includes('text/plain')) {
			this.fileClipboard.clearRemoteFiles();
			// xrdp's sign-in screen does not have a remote clipboard consumer yet.
			if (/^[\u0020-\u007e]{1,256}$/u.test(text)) {
				const modifiers = [0x1d, 0xe01d, 0xe05b, 0xe05c].filter((code) => this.pressedKeys.has(code));
				try {
					this.apply(() => modifiers.map((code) => Backend.DeviceEvent.keyReleased(code)));
					this.sendText(text);
				} catch (cause) {
					this.inputFailure(cause);
				} finally {
					this.apply(() => modifiers.map((code) => Backend.DeviceEvent.keyPressed(code)));
				}
				return;
			}
			const original = this.session;
			void this.textClipboard
				.paste(text)
				.then(() => {
					if (!this.closed && this.session === original) this.pasteRemote();
				})
				.catch(this.inputFailure);
		}
	};

	private readonly key = (event: KeyboardEvent) => {
		if (this.closed || !this.session || this.textInputActive || event.isComposing || event.key === 'Process') {
			return;
		}
		if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'v') {
			// Native paste grants access to browser-provided files. Dispatch one remote paste after clipboard setup.
			if (this.fileClipboard.isUploading()) {
				event.preventDefault();
				if (event.type === 'keydown') this.pasteRemote();
			}
			event.stopPropagation();
			return;
		}
		const scancode = DESKTOP_SCANCODES[event.code];
		if (!scancode && event.key.length !== 1) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		if (event.type === 'keyup' && scancode && this.pressedKeys.delete(scancode)) {
			this.apply(() => [Backend.DeviceEvent.keyReleased(scancode)]);
			return;
		}
		if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
			if (event.type === 'keydown') {
				if (!this.options.sendModifiedText(event.key)) this.sendText(event.key);
			}
		} else if (scancode && event.type === 'keydown') {
			this.pressedKeys.add(scancode);
			this.apply(() => [Backend.DeviceEvent.keyPressed(scancode)]);
		}
	};

	readonly sendKey = ({ code }: RemoteDesktopKey, down: boolean): boolean => {
		const scancode = DESKTOP_SCANCODES[code];
		if (!scancode || this.closed || !this.session) return false;
		if (down) this.pressedKeys.add(scancode);
		else if (!this.pressedKeys.delete(scancode)) return false;
		return this.apply(() => [
			down ? Backend.DeviceEvent.keyPressed(scancode) : Backend.DeviceEvent.keyReleased(scancode),
		]);
	};

	private readonly release = () => {
		this.flushPointer();
		this.pressedKeys.clear();
		this.pressedButtons.clear();
		try {
			if (!this.closed) {
				this.session?.releaseAllInputs();
			}
		} catch (cause) {
			this.inputFailure(cause);
		}
	};

	private readonly releaseButton = (event: MouseEvent) => {
		if (this.pressedButtons.delete(event.button)) {
			this.apply(() => [Backend.DeviceEvent.mouseButtonReleased(event.button)]);
		}
	};

	private readonly mouse = (event: MouseEvent) => {
		if (event.isTrusted && this.touchPointer) {
			this.touchPointer.style.display = 'none';
		}
		if (this.closed || !this.session) {
			return;
		}
		event.preventDefault();
		const rect = this.canvas.getBoundingClientRect();
		const pointerX = Math.max(
			0,
			Math.min(
				this.canvas.width - 1,
				Math.round(((event.clientX - rect.left) * this.canvas.width) / Math.max(1, rect.width)),
			),
		);
		const pointerY = Math.max(
			0,
			Math.min(
				this.canvas.height - 1,
				Math.round(((event.clientY - rect.top) * this.canvas.height) / Math.max(1, rect.height)),
			),
		);
		this.pendingPointer = { x: pointerX, y: pointerY };
		if (event.type === 'mousemove') {
			// Retain the latest position; keys/buttons flush it first without waiting for this timer.
			this.pointerTimer ??= setTimeout(this.flushPointer, POINTER_INTERVAL_MS);
			return;
		}
		if (event.type === 'mousedown') {
			this.keyboardAnchor.move(event.clientX, event.clientY);
			this.focus();
			this.pressedButtons.add(event.button);
			this.apply(() => [Backend.DeviceEvent.mouseButtonPressed(event.button)]);
		}
		if (event.type === 'mouseup') {
			this.releaseButton(event);
			this.flushPointer();
		}
	};

	private readonly wheel = (event: WheelEvent) => {
		event.preventDefault();
		const unit = event.deltaMode === 1 ? 1 : event.deltaMode === 2 ? 2 : 0;
		this.apply(() => [
			Backend.DeviceEvent.wheelRotations(true, -event.deltaY, unit),
			Backend.DeviceEvent.wheelRotations(false, -event.deltaX, unit),
		]);
	};

	private readonly context = (event: Event) => event.preventDefault();

	private readonly flushResize = () => {
		this.resizeTimer = null;
		const display = this.latestDisplay;
		if (this.closed || !this.session || !display) {
			return;
		}
		if (
			this.requestedDisplay?.width === display.width &&
			this.requestedDisplay.height === display.height &&
			this.scaleFactor(this.requestedDisplay) === this.scaleFactor(display)
		) {
			return;
		}
		this.flushPointer();
		try {
			this.session.resize(display.width, display.height, this.scaleFactor(display));
			this.requestedDisplay = display;
		} catch (cause) {
			this.inputFailure(cause);
		}
	};

	private readonly keyboard: HTMLTextAreaElement;
	private readonly keyboardAnchor: RdpKeyboardAnchor;
	private readonly touchPointer: HTMLElement | null;
	private touchMode: RemoteTouchMode;
	readonly textClipboard: DesktopClipboard;
	private readonly detachTextInput: () => void;
	readonly fileClipboard: RdpFileClipboard;
	private readonly stopPresenting: () => void;

	constructor(private readonly options: RemoteDesktopPeerOptions) {
		this.element.style.width = '100%';
		this.element.style.height = '100%';
		this.element.style.display = 'flex';
		this.element.style.position = 'relative';
		this.element.style.alignItems = 'center';
		this.element.style.justifyContent = 'center';
		this.canvas.style.cssText = this.options.fillViewport
			? 'width:100%;height:100%;object-fit:fill'
			: 'max-width:100%;max-height:100%;object-fit:contain';
		this.element.append(this.canvas);
		this.touchPointer = this.options.hasTouch ? document.createElement('i') : null;
		if (this.touchPointer) {
			this.touchPointer.className = 'fas fa-arrow-pointer';
			this.touchPointer.setAttribute('aria-hidden', 'true');
			this.touchPointer.dataset.rdpTouchPointer = '';
			Object.assign(this.touchPointer.style, {
				position: 'absolute',
				display: 'none',
				pointerEvents: 'none',
				zIndex: '2',
				fontSize: '18px',
				lineHeight: '1',
				color: '#fff',
				textShadow: '0 0 2px #000, 1px 1px 1px #000',
			});
			this.element.append(this.touchPointer);
		}
		this.keyboard = this.options.mobileInput ?? document.createElement('textarea');
		if (!this.options.mobileInput) {
			this.keyboard.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;pointer-events:none';
			this.keyboard.setAttribute('aria-hidden', 'true');
			this.keyboard.tabIndex = -1;
			this.element.append(this.keyboard);
		}
		this.keyboardAnchor = new RdpKeyboardAnchor(this.element, this.canvas, this.keyboard);
		this.touchMode = this.options.touchMode;
		this.stopPresenting = attachRdpFramePresenter(this.canvas, this.fail);
		this.fileClipboard = new RdpFileClipboard({ onFailure: this.inputFailure, paste: this.pasteRemote });
		this.textClipboard = new DesktopClipboard(this.element, {
			send: async (text) => {
				const original = this.session;
				if (this.closed || !original) throw new RemoteDesktopFailure('remote_unavailable', 'not_dispatched');
				if (this.fileClipboard.isUploading()) throw new DesktopClipboardError('busy');
				this.fileClipboard.clearRemoteFiles();
				const content = new Backend.ClipboardData();
				try {
					content.addText('text/plain', text);
					const task = original.onClipboardPaste(content);
					this.clipboardTasks.add(task);
					try {
						await task;
						if (!this.closed) this.lastClipboardText = text;
					} finally {
						this.clipboardTasks.delete(task);
					}
				} finally {
					content.free();
				}
			},

			onReceive: this.options.onClipboard,
			ownsSystemClipboard: this.options.ownsSystemClipboard,
			onFailure: this.inputFailure,

			canSync: (text) =>
				!this.fileClipboard.isUploading() &&
				(!this.fileClipboard.hasFiles() || text !== this.lastClipboardText),
		});
		this.keyboard.addEventListener('keydown', this.key);
		this.keyboard.addEventListener('keyup', this.key);
		this.detachTextInput = attachMobileInput(
			this.keyboard,
			(text) => {
				if (!this.options.sendModifiedText(text)) this.sendText(text);
			},
			this.sendKey,
			() => !this.closed && !!this.session && !this.textInputActive,
			false,
		);
		this.keyboard.addEventListener('paste', this.paste);
		this.keyboard.addEventListener('blur', this.release);
		this.canvas.addEventListener('mousedown', this.mouse);
		this.canvas.addEventListener('mouseup', this.mouse);
		this.canvas.addEventListener('mousemove', this.mouse);
		this.canvas.addEventListener('wheel', this.wheel, { passive: false });
		this.canvas.addEventListener('contextmenu', this.context);
		window.addEventListener('mouseup', this.releaseButton);
		window.addEventListener('blur', this.release);
	}

	private apply(create: () => ReturnType<typeof Backend.DeviceEvent.keyPressed>[]): boolean {
		if (this.pointerTimer !== null) {
			clearTimeout(this.pointerTimer);
			this.pointerTimer = null;
		}
		const pointer = this.pendingPointer;
		this.pendingPointer = null;
		if (this.closed || !this.session) {
			return false;
		}
		try {
			const transaction = new Backend.InputTransaction();
			if (pointer) {
				transaction.addEvent(Backend.DeviceEvent.mouseMove(pointer.x, pointer.y));
			}
			for (const event of create()) {
				transaction.addEvent(event);
			}
			this.session.applyInputs(transaction);
			return true;
		} catch (cause) {
			this.inputFailure(cause);
			return false;
		}
	}

	sendText(text: string) {
		if (this.closed || !this.session) {
			return;
		}
		if (new TextEncoder().encode(text).byteLength > 65536) {
			throw new RemoteDesktopFailure('input_failed', 'not_dispatched');
		}
		let batch: string[] = [];

		const submit = () => {
			const characters = batch;
			batch = [];
			return this.apply(() =>
				characters.flatMap((character) => {
					if (character === '\n' || character === '\r' || character === '\t') {
						const code = character === '\t' ? 0x0f : 0x1c;
						return [Backend.DeviceEvent.keyPressed(code), Backend.DeviceEvent.keyReleased(code)];
					}
					return [
						Backend.DeviceEvent.unicodePressed(character),
						Backend.DeviceEvent.unicodeReleased(character),
					];
				}),
			);
		};

		for (const character of text) {
			batch.push(character);
			if (batch.length === TEXT_BATCH_CHARACTERS) {
				if (!submit()) {
					return;
				}
			}
		}
		if (batch.length) {
			submit();
		}
	}

	focus() {
		if (!this.closed && this.session && !this.options.hasTouch) {
			this.keyboardAnchor.update();
			this.keyboard.focus({ preventScroll: true });
		}
	}

	private scaleFactor(display: RemoteDesktopDisplay) {
		return Math.min(500, Math.max(100, Math.round((display.dpi / 96) * 100)));
	}

	resize(display: RemoteDesktopDisplay) {
		this.latestDisplay = { width: display.width, height: display.height, dpi: display.dpi };
		if (this.resizeTimer !== null) {
			clearTimeout(this.resizeTimer);
			this.resizeTimer = null;
		}
		if (!this.closed && this.session) {
			// Keep the existing bitmap during a drag instead of repeatedly rebuilding the remote desktop.
			this.resizeTimer = setTimeout(this.flushResize, RESIZE_QUIET_MS);
		}
	}

	private async openSession(connection: RemoteDesktopSession, display: RemoteDesktopDisplay) {
		await initialize();
		if (this.closed) {
			return;
		}
		const builder = new Backend.SessionBuilder();
		let connected: RdpSession;
		try {
			builder.username(connection.username).free();
			builder.password(connection.password).free();
			builder.serverDomain(connection.domain).free();
			builder
				.destination(
					(connection.host.includes(':') ? '[' + connection.host + ']' : connection.host) +
						':' +
						connection.port,
				)
				.free();
			builder.proxyAddress(connection.socketUrl).free();
			builder.authToken('').free();
			builder.renderCanvas(this.canvas).free();
			builder.desktopSize(new Backend.DesktopSize(display.width, display.height)).free();
			builder.extension(displayControl(true)).free();
			builder.extension(enableCredssp(true)).free();
			builder.extension(outboundMessageSizeLimit(remoteDesktopFrameMaxBytes)).free();
			for (const extension of this.fileClipboard.getBuilderExtensions()) {
				builder.extension(extension).free();
			}
			builder.setCursorStyleCallbackContext(null).free();
			builder
				.setCursorStyleCallback((kind: unknown, data: unknown, hotspotX: unknown, hotspotY: unknown) => {
					if (this.closed) {
						return;
					}
					if (kind === 'hidden') {
						this.canvas.style.cursor = 'none';
					} else if (kind === 'default') {
						this.canvas.style.cursor = 'default';
					} else if (
						kind === 'url' &&
						typeof data === 'string' &&
						data.startsWith('data:image/png;base64,') &&
						data.length <= 128 * 1024 &&
						typeof hotspotX === 'number' &&
						typeof hotspotY === 'number' &&
						Number.isFinite(hotspotX) &&
						Number.isFinite(hotspotY)
					) {
						this.canvas.style.cursor = `url(${data}) ${Math.max(0, Math.round(hotspotX))} ${Math.max(0, Math.round(hotspotY))}, default`;
					}
				})
				.free();
			builder
				.remoteClipboardChangedCallback((data: unknown) => {
					if (!(data instanceof Backend.ClipboardData)) {
						return;
					}
					try {
						if (!this.closed) this.fileClipboard.clearRemoteFiles();
						for (const item of data.items()) {
							try {
								if (item.mimeType() !== 'text/plain') {
									continue;
								}
								const value: unknown = item.value();
								if (typeof value === 'string') {
									this.lastClipboardText = value;
									this.textClipboard.receive(value);
								} else if (value instanceof Uint8Array && value.byteLength <= MAX_CLIPBOARD_BYTES) {
									this.lastClipboardText = new TextDecoder().decode(value);
									this.textClipboard.receive(this.lastClipboardText);
								}
							} finally {
								item.free();
							}
						}
					} catch (cause) {
						this.inputFailure(cause);
					} finally {
						data.free();
					}
				})
				.free();
			builder
				.forceClipboardUpdateCallback(() => {
					if (!this.closed) {
						this.textClipboard.sync();
					}
				})
				.free();
			connected = await builder.connect();
		} finally {
			builder.free();
		}
		this.session = connected;
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.timer = null;
		try {
			if (this.closed) {
				connected.shutdown();
			} else {
				this.fileClipboard.setSession(connected);
				const negotiated = connected.desktopSize();
				try {
					this.requestedDisplay = { width: negotiated.width, height: negotiated.height, dpi: 96 };
				} finally {
					negotiated.free();
				}
				if (this.options.hasTouch) {
					this.touch = new DesktopTouch(this.element, this.canvas, this.touchMode, this.showTouchPointer);
				}
				this.resize(this.latestDisplay ?? display);
				this.options.onState('connected');
				this.focus();
			}
			const termination = await connected.run();
			termination.free();
			if (!this.closed) {
				this.options.onState('disconnected');
			}
		} finally {
			if (this.session === connected) {
				this.session = null;
			}
			this.fileClipboard.close();
			await Promise.allSettled([this.fileClipboard.settled(), ...this.clipboardTasks]);
			connected.free();
		}
	}

	private readonly showTouchPointer = (clientX: number, clientY: number): void => {
		const rect = this.element.getBoundingClientRect();
		if (!this.touchPointer || rect.width <= 0 || rect.height <= 0) {
			return;
		}
		this.touchPointer.style.left = `${((clientX - rect.left) / rect.width) * 100}%`;
		this.touchPointer.style.top = `${((clientY - rect.top) / rect.height) * 100}%`;
		this.touchPointer.style.display = 'block';
	};

	connect(connection: RemoteDesktopSession, display: RemoteDesktopDisplay): void {
		if (this.closed || this.started || connection.protocol !== 'rdp') {
			throw new RemoteDesktopFailure('conflict', 'not_dispatched');
		}
		this.started = true;
		this.timer = setTimeout(() => this.fail(new RemoteDesktopFailure('remote_unavailable', 'unknown')), 30_000);
		void this.openSession(connection, display).catch((cause: unknown) => {
			if (this.timer) {
				clearTimeout(this.timer);
			}
			this.timer = null;
			if (this.closed) {
				this.options.onDiagnostic?.('DESKTOP_CLEANUP_FAILED');
			} else {
				this.fail(cause);
			}
		});
	}

	setTouchMode(mode: RemoteTouchMode): void {
		this.touchMode = mode;
		this.touch?.setMode(mode);
	}

	setTextInputActive(active: boolean): void {
		this.release();
		this.textInputActive = active;
	}

	close(): void {
		if (this.closed) {
			return;
		}
		this.release();
		this.closed = true;
		this.keyboardAnchor.close();
		this.fileClipboard.close();
		this.stopPresenting();
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.timer = null;
		if (this.resizeTimer !== null) {
			clearTimeout(this.resizeTimer);
			this.resizeTimer = null;
		}
		this.textClipboard.close();
		this.touch?.close();
		this.keyboard.removeEventListener('keydown', this.key);
		this.keyboard.removeEventListener('keyup', this.key);
		this.detachTextInput();
		this.keyboard.removeEventListener('paste', this.paste);
		this.keyboard.removeEventListener('blur', this.release);
		this.canvas.removeEventListener('mousedown', this.mouse);
		this.canvas.removeEventListener('mouseup', this.mouse);
		this.canvas.removeEventListener('mousemove', this.mouse);
		this.canvas.removeEventListener('wheel', this.wheel);
		this.canvas.removeEventListener('contextmenu', this.context);
		window.removeEventListener('blur', this.release);
		window.removeEventListener('mouseup', this.releaseButton);
		try {
			this.session?.shutdown();
		} finally {
			if (!this.options.mobileInput) {
				this.keyboard.remove();
			}
			this.element.remove();
		}
	}
}
