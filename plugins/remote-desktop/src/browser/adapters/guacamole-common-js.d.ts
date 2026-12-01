declare module 'guacamole-common-js' {
	interface MouseState {
		x: number;
		y: number;
		left: boolean;
		middle: boolean;
		right: boolean;
	}

	class Tunnel {
		static readonly State: { CLOSED: number };

		constructor(url: string);

		onerror: (() => void) | null;
		onstatechange: ((state: number) => void) | null;
	}

	class Display {
		onresize: (() => void) | null;

		getElement(): HTMLElement;

		getWidth(): number;

		getHeight(): number;

		scale(ratio: number): void;

		showCursor(shown: boolean): void;
	}

	class Client {
		static readonly State: { CONNECTED: number; DISCONNECTED: number };

		constructor(tunnel: Tunnel);

		onerror: (() => void) | null;
		onstatechange: ((state: number) => void) | null;
		onclipboard: ((stream: InputStream, mimetype: string) => void) | null;

		getDisplay(): Display;

		connect(data: string): void;

		disconnect(): void;

		sendMouseState(state: MouseState, applyDisplayScale: boolean): void;

		sendKeyEvent(pressed: 0 | 1, keysym: number): void;

		sendSize(width: number, height: number): void;

		createClipboardStream(mimetype: string): OutputStream;
	}

	interface InputStream {
		sendAck(message: string, code: number): void;
	}

	interface OutputStream {
		readonly index: number;
	}

	class ArrayBufferReader {
		constructor(stream: InputStream);

		ondata: ((data: ArrayBuffer) => void) | null;
		onend: (() => void) | null;
	}

	class StringWriter {
		constructor(stream: OutputStream);

		sendText(text: string): void;

		sendEnd(): void;
	}

	class Keyboard {
		constructor(element: HTMLElement);

		onkeydown: ((key: number) => boolean) | null;
		onkeyup: ((key: number) => void) | null;

		reset(): void;
	}

	class Mouse {
		constructor(element: HTMLElement);

		onEach(events: string[], handler: (event: { state: MouseState }) => void): void;
	}

	const Guacamole: {
		Client: typeof Client;
		Tunnel: typeof Tunnel;
		WebSocketTunnel: typeof Tunnel;
		Mouse: typeof Mouse;
		Keyboard: typeof Keyboard;
		ArrayBufferReader: typeof ArrayBufferReader;
		StringWriter: typeof StringWriter;
	};
	export default Guacamole;
}
