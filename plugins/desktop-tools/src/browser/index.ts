import type { PluginModuleApi } from 'nexus-terminal/browser';
import type { DesktopApi, RemoteDesktopPeer } from './desktop-api';
import { DesktopDisplaySchema } from '../shared/desktop-session';
import { requestDesktopModes, requestDesktopSession } from './desktop-session-client';
import './clients.css';

// Publish only the controls the view needs. Protocol clients retain their
// own WebSocket, WASM session, callbacks and clipboard transfer state.
function attachView(
	client: RemoteDesktopPeer,
	signal: AbortSignal,
	attach: (peer: RemoteDesktopPeer) => void,
	connect: () => void,
) {
	const { textClipboard: text, fileClipboard: files } = client;
	let closed = false;

	function close() {
		if (closed) return;
		closed = true;
		signal.removeEventListener('abort', close);
		client.close();
	}

	signal.addEventListener('abort', close, { once: true });
	try {
		attach({
			element: client.element,
			textClipboard: {
				readSystem: text.readSystem.bind(text),
				paste: text.paste.bind(text),
				copyToSystem: text.copyToSystem.bind(text),
				errorReason: text.errorReason.bind(text),
			},
			fileClipboard: files && {
				subscribe: files.subscribe.bind(files),
				download: files.download.bind(files),

				upload: (selection) => files.upload(selection),
			},
			resize: client.resize.bind(client),
			focus: client.focus.bind(client),
			setTouchMode: client.setTouchMode.bind(client),
			fitScreen: client.fitScreen.bind(client),
			suspendAutoResize: client.suspendAutoResize?.bind(client),
			sendText: client.sendText.bind(client),
			sendKey: client.sendKey.bind(client),
			close,
		});
		if (!closed) connect();
	} catch (cause) {
		close();
		throw cause;
	}
}

export const activate: PluginModuleApi['activate'] = (context) => {
	const desktop: DesktopApi = {
		modes(signal) {
			return requestDesktopModes(context.app.http, AbortSignal.any([context.signal, signal]));
		},

		parseDisplay(value) {
			return DesktopDisplaySchema.safeParse(value).data;
		},

		async connect(input, protocol, options, lifetime, attach) {
			const signal = AbortSignal.any([context.signal, lifetime]);
			const result = await requestDesktopSession(context.app.http, input, signal);
			if (result.kind === 'certificate') return result;
			const url = context.app.ws.url('/desktop');
			const query = new URLSearchParams({ ticket: result.ticket }).toString();
			if (result.kind === 'guacamole') {
				const { GuacamoleDesktop } = await import('./adapters/guacamole');
				signal.throwIfAborted();
				const gateway = new GuacamoleDesktop(options, url, protocol, input.display);
				attachView(gateway, signal, attach, () => gateway.connect(query));
			} else {
				const Client =
					result.protocol === 'rdp'
						? (await import('./adapters/rdp-desktop')).RdpDesktop
						: (await import('./adapters/vnc-desktop')).VncDesktop;
				signal.throwIfAborted();
				const client = new Client(options);
				attachView(client, signal, attach, () =>
					client.connect({ ...result, socketUrl: url + '?' + query }, input.display),
				);
			}
			return undefined;
		},
	};
	context.provide('desktop', desktop);
	context.self.readiness.set({ state: 'ready' });
};
