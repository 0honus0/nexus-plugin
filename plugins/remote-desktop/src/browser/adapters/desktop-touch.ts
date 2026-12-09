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
	}

	private readonly handle = (event: TouchEvent) => {
		event.preventDefault();
		event.stopImmediatePropagation();
		if (this.interrupted) {
			if (event.touches.length === 0 || (event.type === 'touchstart' && event.touches.length === 1)) {
				this.interrupted = false;
			}
			if (this.interrupted) return;
		}
		const touch = event.touches[0];
		if (event.type === 'touchstart' && touch) {
			this.cancel();
			this.fingers = event.touches.length;
			this.startX = this.lastX = touch.clientX;
			this.startY = this.lastY = touch.clientY;
			this.moved = false;
			this.held = false;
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
		} else if (event.type === 'touchmove' && touch && this.fingers === event.touches.length) {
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
			if (this.fingers > 1) {
				this.surface.dispatchEvent(
					new WheelEvent('wheel', {
						bubbles: true,
						cancelable: true,
						...this.pointerPosition(),
						deltaX: -deltaX,
						deltaY: -deltaY,
					}),
				);
				return;
			}
			this.movePointer(touch.clientX, touch.clientY, deltaX, deltaY);
			this.mouse('mousemove');
		} else if (event.type === 'touchend' && this.fingers > 0) {
			if (event.touches.length > 0) {
				return;
			}
			if (!this.dragging && !this.moved && !this.held) {
				this.mouse('mousedown', this.fingers > 1 ? 2 : 0);
				this.mouse('mouseup', this.fingers > 1 ? 2 : 0);
				if (this.fingers === 1) this.lastTap = { x: this.lastX, y: this.lastY, time: performance.now() };
			}
			this.cancel();
		} else if (event.type === 'touchcancel') {
			this.interrupted = event.touches.length > 0;
			this.lastTap = undefined;
			this.cancel();
		}
	};

	setMode(value: RemoteTouchMode): void {
		if (value === this.mode) return;
		this.interrupted ||= this.fingers > 0;
		this.cancel();
		this.lastTap = undefined;
		this.mode = value;
	}

	close(): void {
		this.cancel();
		for (const event of touchEvents) {
			this.element.removeEventListener(event, this.handle, true);
		}
		this.element.style.touchAction = this.previousTouchAction;
	}
}
