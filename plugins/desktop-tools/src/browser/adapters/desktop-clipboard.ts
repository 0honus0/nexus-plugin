import { RemoteDesktopFailure } from '../desktop-peer';

export const MAX_CLIPBOARD_BYTES = 1024 * 1024;

export function normalizeClipboardText(text: string): string {
	return text.replace(/\r\n?/gu, '\n');
}

export class DesktopClipboardError extends Error {
	constructor(readonly reason: 'encoding' | 'busy' | 'too-large') {
		super(reason);
	}
}

function validate(text: string): void {
	if (new TextEncoder().encode(text).byteLength > MAX_CLIPBOARD_BYTES) {
		throw new DesktopClipboardError('too-large');
	}
}

export class DesktopClipboard {
	errorReason(error: unknown) {
		return error instanceof DesktopClipboardError ? error.reason : undefined;
	}

	private closed = false;
	private reading: Promise<void> | null = null;
	private lastRemote: string | undefined;
	private lastSent: string | undefined;

	constructor(
		private readonly element: HTMLElement,
		private readonly options: {
			send(text: string): void | Promise<void>;
			onReceive(text: string): void;
			onFailure(failure: RemoteDesktopFailure): void;
			ownsSystemClipboard(): boolean;
			canSync?(text: string): boolean;
		},
	) {
		element.addEventListener('focusin', this.sync);
		window.addEventListener('focus', this.sync);
	}

	private ownsSystemClipboard(): boolean {
		return !this.closed && this.options.ownsSystemClipboard();
	}

	private canSync(): boolean {
		return this.ownsSystemClipboard() && this.element.contains(document.activeElement);
	}

	readonly sync = (): void => {
		if (!this.canSync() || this.reading || !navigator.clipboard?.readText || !navigator.permissions) return;
		this.reading = (async () => {
			const permission = await navigator.permissions.query({ name: 'clipboard-read' as PermissionName });
			if (permission.state !== 'granted' || !this.canSync()) return;
			const text = await this.readSystem();
			if (
				!this.canSync() ||
				text === this.lastRemote ||
				text === this.lastSent ||
				this.options.canSync?.(text) === false
			)
				return;
			await this.paste(text);
		})()
			.catch(() => {
				// Browsers that require a user gesture can use the clipboard dialog.
			})
			.finally(() => {
				this.reading = null;
			});
	};

	async readSystem(): Promise<string> {
		if (!this.ownsSystemClipboard() || !navigator.clipboard?.readText) throw new Error('CLIPBOARD_UNAVAILABLE');
		const value = await navigator.clipboard.readText();
		if (!this.ownsSystemClipboard()) throw new Error('CLIPBOARD_UNAVAILABLE');
		const text = normalizeClipboardText(value);
		validate(text);
		return text;
	}

	async copyToSystem(text: string): Promise<void> {
		if (!this.ownsSystemClipboard() || !navigator.clipboard?.writeText) throw new Error('CLIPBOARD_UNAVAILABLE');
		validate(text);
		await navigator.clipboard.writeText(text);
	}

	async paste(text: string): Promise<void> {
		if (this.closed) throw new Error('CLIPBOARD_UNAVAILABLE');
		text = normalizeClipboardText(text);
		validate(text);
		await this.options.send(text);
		if (this.closed) return;
		this.lastSent = text;
		this.lastRemote = undefined;
	}

	receive(text: string): void {
		if (this.closed) return;
		text = normalizeClipboardText(text);
		try {
			validate(text);
		} catch (cause) {
			this.options.onFailure(new RemoteDesktopFailure('input_failed', 'not_dispatched', { cause }));
			return;
		}
		this.lastRemote = text;
		this.lastSent = undefined;
		this.options.onReceive(text);
		if (!this.ownsSystemClipboard()) return;
		void this.copyToSystem(text).catch(() => {
			// The received value remains selectable in the clipboard dialog.
		});
	}

	close(): void {
		this.closed = true;
		this.lastRemote = this.lastSent = undefined;
		this.element.removeEventListener('focusin', this.sync);
		window.removeEventListener('focus', this.sync);
	}
}
