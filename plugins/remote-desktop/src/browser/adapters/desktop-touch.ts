import type { RemoteTouchMode } from '../desktop-peer';

const touchEvents = ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const;

export class DesktopTouch {
	private mode: RemoteTouchMode;
	private readonly previousTouchAction: string;
	private startX = 0;
	private startY = 0;
	private lastX = 0;
	private lastY = 0;
	private cursorX = 0;
	private cursorY = 0;
	private cursorInitialized = false;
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

	private mouse(type: string, button = 0) {
		const mask = button === 2 ? 2 : 1;
		if (type === 'mousedown') {
			this.buttons |= mask;
		} else if (type === 'mouseup') {
			this.buttons &= ~mask;
		}
		const rect = this.surface.getBoundingClientRect();
		this.cursorX = Math.max(0, Math.min(Math.max(0, rect.width - 1), this.cursorX));
		this.cursorY = Math.max(0, Math.min(Math.max(0, rect.height - 1), this.cursorY));
		this.onPointer?.(rect.left + this.cursorX, rect.top + this.cursorY);
		const event = new MouseEvent(type, {
			bubbles: true,
			cancelable: true,
			clientX: rect.left + this.cursorX,
			clientY: rect.top + this.cursorY,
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
			const rect = this.surface.getBoundingClientRect();
			if (this.mode === 'direct') {
				this.cursorX = touch.clientX - rect.left;
				this.cursorY = touch.clientY - rect.top;
			} else if (!this.cursorInitialized) {
				this.cursorX = rect.width / 2;
				this.cursorY = rect.height / 2;
			}
			this.cursorInitialized = true;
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
				const rect = this.surface.getBoundingClientRect();
				this.surface.dispatchEvent(
					new WheelEvent('wheel', {
						bubbles: true,
						cancelable: true,
						clientX: rect.left + this.cursorX,
						clientY: rect.top + this.cursorY,
						deltaX: -deltaX,
						deltaY: -deltaY,
					}),
				);
				return;
			}
			const rect = this.surface.getBoundingClientRect();
			this.cursorX = Math.max(
				0,
				Math.min(rect.width - 1, this.mode === 'direct' ? touch.clientX - rect.left : this.cursorX + deltaX),
			);
			this.cursorY = Math.max(
				0,
				Math.min(rect.height - 1, this.mode === 'direct' ? touch.clientY - rect.top : this.cursorY + deltaY),
			);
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
