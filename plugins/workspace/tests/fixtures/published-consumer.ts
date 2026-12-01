import type { PluginModuleApi as NodePlugin, PluginServicesApi as NodeServices } from 'nexus-terminal/node';
import type { PluginModuleApi as BrowserPlugin } from 'nexus-terminal/browser';
import { UiButton } from 'nexus-terminal/browser/ui';
import { h, type EmitFn, type FunctionalComponent } from 'vue';
import type {} from '@nexus-terminal/ssh/ssh-api';
import type { ConnectionDialError } from '@nexus-terminal/connections/connections-api';
import type { CredentialError } from '@nexus-terminal/credentials/credentials-api';
import type {} from '@nexus-terminal/connections/connections-client-api';
import type {} from '@nexus-terminal/credentials/credentials-client-api';
import type {} from '@nexus-terminal/remote-tools/remote-tools-api';
import type {
	FileManagerListComponent,
	FileManagerListEmits,
	FileManagerListEntry,
	FileManagerListProps,
	FileManagerListSlots,
} from '@nexus-terminal/workspace/file-manager-api';
import { RemoteCommandSchema } from '@nexus-terminal/remote-tools/remote-tools-types';
import PublishedFileList from './PublishedFileList.vue';

declare module 'nexus-terminal/node' {
	interface PluginServicesApi {
		readonly '@fixture/first-provider': { readonly catalog: { read(): string } };
		readonly '@fixture/second-provider': { readonly catalog: { read(): number } };
	}
}

export const secondProvider: NodePlugin['activate'] = (context) => {
	const catalog = { read: () => 2 } satisfies NodeServices['@fixture/second-provider']['catalog'];
	context.provide('catalog', catalog);
	context.self.readiness.set({ state: 'ready' });
};

export const invalidSecondCatalog = {
	// @ts-expect-error A provider validates against its own contract even when another package uses the same name.
	read: () => 'first provider result',
} satisfies NodeServices['@fixture/second-provider']['catalog'];

export function consumeNode(context: Parameters<NodePlugin['activate']>[0], expectedKey: Buffer) {
	context.use(
		{
			ssh: ['@nexus-terminal/ssh', 'ssh'],
			credentials: ['@nexus-terminal/credentials', 'credentials'],
			connections: ['@nexus-terminal/connections', 'connections'],
			tools: ['@nexus-terminal/remote-tools', 'remoteTools'],
			first: ['@fixture/first-provider', 'catalog'],
			second: ['@fixture/second-provider', 'catalog'],
		},
		async (scope) => {
			const { connections, credentials, tools, first, second } = scope.plugin;
			first.read().toUpperCase();
			second.read().toFixed();
			// @ts-expect-error The two providers have different contracts for the same service name.
			second.read().toUpperCase();
			const [profile] = (await connections.list()).connections;
			if (!profile || profile.type !== 'ssh') return;
			if (profile.credentialId) await credentials.get(profile.credentialId);
			const { connection } = await connections.dialSsh(profile, {
				hostVerifier: (key) => key.equals(expectedKey),

				signal: scope.signal,
			});
			scope.onDispose(() => connection.close());
			const remote = tools.bind(connection, scope);
			await remote.execute(RemoteCommandSchema.parse({ executable: 'true' }));
		},
	);
}

const FileList: FileManagerListComponent = PublishedFileList;

export function verifyFileSelection(
	emit: EmitFn<FileManagerListEmits>,
	entry: FileManagerListEntry,
	event: KeyboardEvent,
) {
	// @ts-expect-error File selection delivers the original mouse event.
	emit('select', entry, event);
}

const listWithoutNavigation: FunctionalComponent<
	FileManagerListProps,
	FileManagerListEmits,
	FileManagerListSlots
> = () => null;

// @ts-expect-error The renderer exposes navigation for the complete listing.
export const incompatibleFileList: FileManagerListComponent = listWithoutNavigation;

export const consumeBrowser: BrowserPlugin['activate'] = (context) => {
	context.contribute({
		widgets: [
			{
				id: 'fixture',
				label: 'Fixture',

				component: () => h(UiButton),
			},
		],
	});
	context.use(
		{
			connections: ['@nexus-terminal/connections', 'connections'],
			credentials: ['@nexus-terminal/credentials', 'credentials'],
			workspace: ['@nexus-terminal/workspace', 'fileManager'],
		},
		(scope) => {
			void scope.plugin.connections.refresh(scope.signal);
			void scope.plugin.credentials.refresh(scope.signal);
			const registration = scope.plugin.workspace.registerFilePresentation({
				list: FileList,

				open: (file) => file.name.endsWith('.txt'),
			});
			scope.onDispose(registration.unregister);
		},
	);
};

export function errorCode(error: ConnectionDialError | CredentialError): string {
	return error.code;
}

// @ts-expect-error Consumers branch on code or stage. This package path exposes no error constructor.
export { ConnectionDialError as DialErrorConstructor } from '@nexus-terminal/connections/connections-api';

// @ts-expect-error Credentials errors have a type-only contract as well.
export { CredentialError as CredentialErrorConstructor } from '@nexus-terminal/credentials/credentials-api';

// @ts-expect-error The SSH implementation is registered by its plugin and is not a runtime export.
export { Ssh as SshConstructor } from '@nexus-terminal/ssh/ssh-api';
