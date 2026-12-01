/** The Web SDK exposes no remote text caret. Anchor local IME to the last clicked desktop position. */
export class RdpKeyboardAnchor {
	private readonly previousStyle: string | null;
	private readonly resize: ResizeObserver;
	private x = 0;
	private y = 0;
	private closed = false;

	readonly update = () => {
		if (this.closed) return;
		const parent = this.keyboard.offsetParent;
		if (!(parent instanceof HTMLElement)) return;
		const rect = this.canvas.getBoundingClientRect();
		const origin = parent.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0 || origin.width <= 0 || origin.height <= 0) return;
		// offsetParent coordinates also cover transformed dialogs, fullscreen, and the shared mobile input.
		this.keyboard.style.left = `${((rect.left + this.x * rect.width - origin.left) * parent.offsetWidth) / origin.width - parent.clientLeft + parent.scrollLeft}px`;
		this.keyboard.style.top = `${((rect.top + this.y * rect.height - origin.top) * parent.offsetHeight) / origin.height - parent.clientTop + parent.scrollTop}px`;
	};

	constructor(
		element: HTMLElement,
		private readonly canvas: HTMLCanvasElement,
		private readonly keyboard: HTMLTextAreaElement,
	) {
		this.previousStyle = this.keyboard.getAttribute('style');
		this.resize = new ResizeObserver(this.update);
		Object.assign(this.keyboard.style, {
			position: 'absolute',
			left: '0px',
			top: '0px',
			right: 'auto',
			bottom: 'auto',
			padding: '0',
			border: '0',
			margin: '0',
			fontSize: '16px',
			lineHeight: '16px',
			whiteSpace: 'pre',
			overflowWrap: 'normal',
		});
		this.resize.observe(element);
		this.resize.observe(this.canvas);
		window.addEventListener('scroll', this.update, true);
		window.addEventListener('resize', this.update);
		document.addEventListener('fullscreenchange', this.update);
		window.visualViewport?.addEventListener('resize', this.update);
		window.visualViewport?.addEventListener('scroll', this.update);
	}

	move(clientX: number, clientY: number): void {
		const rect = this.canvas.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return;
		this.x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
		this.y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
		this.update();
	}

	close(): void {
		this.closed = true;
		this.resize.disconnect();
		window.removeEventListener('scroll', this.update, true);
		window.removeEventListener('resize', this.update);
		document.removeEventListener('fullscreenchange', this.update);
		window.visualViewport?.removeEventListener('resize', this.update);
		window.visualViewport?.removeEventListener('scroll', this.update);
		if (this.previousStyle === null) this.keyboard.removeAttribute('style');
		else this.keyboard.setAttribute('style', this.previousStyle);
	}
}
