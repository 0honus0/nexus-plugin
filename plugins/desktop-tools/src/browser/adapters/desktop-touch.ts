import type { RemoteTouchMode } from '../desktop-peer';

const touchEvents = ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const;

export class DesktopTouch {
	private mode: RemoteTouchMode;
	private readonly previousTouchAction: string;
	private startX = 0;
	private startY = 0;
	private lastX = 0;
	private lastY = 0;
	private cursorX = 0.5;
	private cursorY = 0.5;
	private moved = false;
	private dragging = false;
	private buttons = 0;
	private fingers = 0;
	private interrupted = false;
	private scale = 1;
	private offsetX = 0;
	private offsetY = 0;
	private pair?: {
		distance: number;
		x: number;
		y: number;
		scale: number;
		offsetX: number;
		offsetY: number;
		action?: 'zoom' | 'scroll';
	};
	private lastTap: { x: number; y: number; time: number } | undefined;
	private held = false;
	private timer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private readonly element: HTMLElement,
		private readonly surface: HTMLElement,
		initialMode: RemoteTouchMode,
		private readonly onPointer?: (clientX: number, clientY: number) => void,
		private readonly dispatchMouse?: (event: MouseEvent) => void,
	) {
		this.mode = initialMode;
		this.previousTouchAction = this.element.style.touchAction;
		this.element.style.touchAction = 'none';
		window.addEventListener('blur', this.interrupt);
		for (const event of touchEvents) {
			this.element.addEventListener(event, this.handle, { capture: true, passive: false });
		}
	}

	private pointerPosition(): { clientX: number; clientY: number } {
		const { left, top, width, height } = this.surface.getBoundingClientRect();
		return {
			clientX: left + Math.min(Math.max(0, width - 1), this.cursorX * width),
			clientY: top + Math.min(Math.max(0, height - 1), this.cursorY * height),
		};
	}

	private movePointer(clientX: number, clientY: number, deltaX: number, deltaY: number): void {
		const { left, top, width, height } = this.surface.getBoundingClientRect();
		if (!width || !height) return;
		// Keep the same point on the desktop if the window animates before the gesture ends.
		const x = this.mode === 'direct' ? clientX - left : this.cursorX * width + deltaX;
		const y = this.mode === 'direct' ? clientY - top : this.cursorY * height + deltaY;
		this.cursorX = Math.max(0, Math.min(width - 1, x)) / width;
		this.cursorY = Math.max(0, Math.min(height - 1, y)) / height;
	}

	private mouse(type: string, button = 0) {
		const mask = button === 2 ? 2 : 1;
		if (type === 'mousedown') {
			this.buttons |= mask;
		} else if (type === 'mouseup') {
			this.buttons &= ~mask;
		}
		const position = this.pointerPosition();
		this.onPointer?.(position.clientX, position.clientY);
		const event = new MouseEvent(type, {
			bubbles: true,
			cancelable: true,
			...position,
			button,
			buttons: this.buttons,
		});
		if (this.dispatchMouse) {
			this.dispatchMouse(event);
		} else {
			this.surface.dispatchEvent(event);
		}
	}

	private cancel() {
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.timer = null;
		if (this.dragging) {
			this.dragging = false;
			this.mouse('mouseup');
		}
		this.fingers = 0;
		this.pair = undefined;
	}

	private readonly interrupt = () => {
		this.interrupted = true;
		this.lastTap = undefined;
		this.cancel();
	};

	fit(): void {
		this.interrupt();
		this.scale = 1;
		this.offsetX = this.offsetY = 0;
		this.element.style.transform = '';
	}

	private movePair(first: Touch, second: Touch): void {
		const pair = this.pair;
		if (!pair) return;
		const x = (first.clientX + second.clientX) / 2;
		const y = (first.clientY + second.clientY) / 2;
		const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
		const spread = Math.abs(distance - pair.distance);
		const travel = Math.hypot(x - pair.x, y - pair.y);
		if (!pair.action) {
			if (Math.max(spread, travel) < 8) return;
			pair.action = spread >= travel ? 'zoom' : 'scroll';
			this.moved = true;
		}
		if (pair.action === 'scroll') {
			this.surface.dispatchEvent(
				new WheelEvent('wheel', {
					bubbles: true,
					cancelable: true,
					...this.pointerPosition(),
					deltaX: this.lastX - x,
					deltaY: this.lastY - y,
				}),
			);
			this.lastX = x;
			this.lastY = y;
			return;
		}
		// Use the unscaled viewport and a centered transform. Fractional translations
		// keep the focal point stable across resizes without changing the remote size.
		const bounds = this.element.parentElement?.getBoundingClientRect();
		if (!bounds?.width || !bounds.height) return;
		this.scale = Math.min(4, Math.max(1, (pair.scale * distance) / Math.max(1, pair.distance)));
		const limit = (this.scale - 1) / 2;

		const clamp = (value: number) => Math.max(-limit, Math.min(limit, value));

		const ratio = this.scale / pair.scale;
		const anchorX = (pair.x - bounds.left) / bounds.width - 0.5;
		const anchorY = (pair.y - bounds.top) / bounds.height - 0.5;
		this.offsetX = clamp(anchorX + (x - pair.x) / bounds.width - (anchorX - pair.offsetX) * ratio);
		this.offsetY = clamp(anchorY + (y - pair.y) / bounds.height - (anchorY - pair.offsetY) * ratio);
		this.element.style.transform = `translate(${this.offsetX * 100}%, ${this.offsetY * 100}%) scale(${this.scale})`;
	}

	private readonly handle = (event: TouchEvent) => {
		event.preventDefault();
		event.stopImmediatePropagation();
		if (event.type === 'touchcancel' || event.touches.length > 2) {
			this.interrupt();
			return;
		}
		if (this.interrupted) {
			if (event.touches.length === 0 || (event.type === 'touchstart' && event.touches.length === 1)) {
				this.interrupted = false;
			}
			if (this.interrupted) return;
		}
		const touch = event.touches[0];
		if (event.type === 'touchstart' && touch) {
			// A replacement finger during a pair is not a new two-finger tap.
			if (this.pair) return this.interrupt();
			const suppressTap = this.fingers > 0 && (this.held || this.dragging || this.moved);
			this.cancel();
			this.fingers = event.touches.length;
			this.startX = this.lastX = touch.clientX;
			this.startY = this.lastY = touch.clientY;
			this.moved = false;
			this.held = false;
			if (this.fingers === 2) {
				const second = event.touches[1];
				this.held = suppressTap;
				this.lastTap = undefined;
				this.lastX = (touch.clientX + second.clientX) / 2;
				this.lastY = (touch.clientY + second.clientY) / 2;
				this.pair = {
					distance: Math.hypot(touch.clientX - second.clientX, touch.clientY - second.clientY),
					x: this.lastX,
					y: this.lastY,
					scale: this.scale,
					offsetX: this.offsetX,
					offsetY: this.offsetY,
				};
				return;
			}
			if (this.mode === 'direct') {
				this.movePointer(touch.clientX, touch.clientY, 0, 0);
			}
			this.mouse('mousemove');
			if (
				this.fingers === 1 &&
				this.lastTap &&
				performance.now() - this.lastTap.time < 300 &&
				Math.hypot(touch.clientX - this.lastTap.x, touch.clientY - this.lastTap.y) <= 16
			) {
				this.dragging = true;
				this.mouse('mousedown');
			}
			this.lastTap = undefined;
			if (this.mode === 'direct' && this.fingers === 1 && !this.dragging) {
				this.timer = setTimeout(() => {
					this.timer = null;
					this.held = true;
					this.mouse('mousedown', 2);
					this.mouse('mouseup', 2);
				}, 350);
			}
		} else if (event.type === 'touchmove' && this.pair && event.touches.length === 1) {
			if (Math.hypot(touch.clientX - this.startX, touch.clientY - this.startY) >= 8) this.interrupt();
		} else if (event.type === 'touchmove' && touch && this.fingers === event.touches.length) {
			if (this.fingers === 2) return this.movePair(touch, event.touches[1]);
			const deltaX = touch.clientX - this.lastX;
			const deltaY = touch.clientY - this.lastY;
			this.lastX = touch.clientX;
			this.lastY = touch.clientY;
			if (Math.hypot(touch.clientX - this.startX, touch.clientY - this.startY) > 8) {
				this.moved = true;
			}
			if (this.moved && this.timer) {
				clearTimeout(this.timer);
				this.timer = null;
			}
			this.movePointer(touch.clientX, touch.clientY, deltaX, deltaY);
			this.mouse('mousemove');
		} else if (event.type === 'touchend' && this.fingers > 0) {
			if (event.touches.length > 0) {
				// Never reinterpret the last finger of a pinch or scroll as a click or drag.
				if (this.moved || this.held) this.interrupt();
				else {
					this.startX = event.touches[0].clientX;
					this.startY = event.touches[0].clientY;
				}
				return;
			}
			if (!this.dragging && !this.moved && !this.held) {
				this.mouse('mousedown', this.fingers > 1 ? 2 : 0);
				this.mouse('mouseup', this.fingers > 1 ? 2 : 0);
				if (this.fingers === 1) this.lastTap = { x: this.lastX, y: this.lastY, time: performance.now() };
			}
			this.cancel();
		}
	};

	setMode(value: RemoteTouchMode): void {
		if (value === this.mode) return;
		if (this.fingers) this.interrupt();
		this.lastTap = undefined;
		this.mode = value;
	}

	close(): void {
		window.removeEventListener('blur', this.interrupt);
		this.fit();
		for (const event of touchEvents) {
			this.element.removeEventListener(event, this.handle, true);
		}
		this.element.style.touchAction = this.previousTouchAction;
	}
}
