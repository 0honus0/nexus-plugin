import type {} from 'nexus-terminal/browser';
import type {
	DesktopDisplay,
	DesktopProtocol,
	DesktopSessionInput,
	DesktopCertificate,
} from '../shared/desktop-session';
import type { RemoteDesktopPeer, RemoteDesktopPeerOptions } from './desktop-peer';

export type {
	DesktopCertificate,
	DesktopDisplay,
	DesktopProtocol,
	DesktopSessionInput,
	DesktopMode,
} from '../shared/desktop-session';

export type {
	RemoteDesktopKey,
	RemoteDesktopPeer,
	RemoteDesktopPeerOptions,
	RemoteDesktopState,
	RemoteTouchMode,
	RemoteDesktopFileClipboard,
	RemoteDesktopFileClipboardState,
	RemoteDesktopClipboardFile,
	RemoteDesktopClipboardProgress,
} from './desktop-peer';

export type DesktopClipboard = RemoteDesktopPeer['textClipboard'];

export interface DesktopApi {
	modes(signal: AbortSignal): Promise<{ guacamole: boolean }>;
	parseDisplay(value: unknown): DesktopDisplay | undefined;
	connect(
		input: DesktopSessionInput,
		protocol: DesktopProtocol,
		options: RemoteDesktopPeerOptions,
		signal: AbortSignal,
		attach: (peer: RemoteDesktopPeer) => void,
	): Promise<DesktopCertificate | undefined>;
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/desktop-tools': { readonly desktop: DesktopApi };
	}
}
