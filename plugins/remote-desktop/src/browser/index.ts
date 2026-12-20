import type { CatalogUiApi } from '@nexus-terminal/ui/ui-api';
import type { DesktopApi } from '@nexus-terminal/desktop-tools/desktop-api';
import { localized } from './locale.js';

import { defineAsyncComponent, defineComponent, h, shallowRef, provide, nextTick } from 'vue';
import { networkKey } from './network.js';
import type { NetworkApi } from '@nexus-terminal/utils/network-api';
import { Monitor } from '@lucide/vue';
import type { PluginModuleApi, PluginWindowProps } from 'nexus-terminal/browser';
import type { ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
import { messages } from './messages';
import './desktop.css';

export const activate: PluginModuleApi['activate'] = (context) => {
	context.app.log.registerMessages({
		en: { ...messages.en.errors, ...messages.en.notices },
		zh: { ...messages.zh.errors, ...messages.zh.notices },
	});

	const services = shallowRef<{
		ui: CatalogUiApi;
		desktop: DesktopApi;
		network: NetworkApi;
		connections: ConnectionsClientApi;
		credentials: CredentialsClientApi;
		dependencySignal: AbortSignal;
	}>();
	const App = defineAsyncComponent(() => import('./DesktopApp.vue'));
	const component = defineComponent({
		props: ['context', 'view'],

		setup(props: PluginWindowProps) {
			provide(networkKey, services);
			return () =>
				services.value
					? h(App, {
							...props,
							ui: services.value.ui,
							desktop: services.value.desktop,
							credentials: services.value.credentials,
							connections: services.value.connections,
							dependencySignal: services.value.dependencySignal,
						})
					: null;
		},
	});
	context.contribute({
		applications: [
			{
				id: 'main',

				label: (locale) => localized(messages, locale).title,

				icon: Monitor,
				component,
				multipleWindows: true,
				defaultWindowSize: { width: 1080, height: 720 },
				scrollMode: 'content',
			},
		],
	});
	context.use(
		{
			ui: ['@nexus-terminal/ui', 'catalog'],
			desktop: ['@nexus-terminal/desktop-tools', 'desktop'],
			network: ['@nexus-terminal/utils', 'network'],
			connections: ['@nexus-terminal/connections', 'connections'],
			credentials: ['@nexus-terminal/credentials', 'credentials'],
		},
		({ plugin, signal, onDispose }) => {
			signal.throwIfAborted();
			onDispose(() => nextTick());
			services.value = { ...plugin, dependencySignal: signal };
			signal.addEventListener(
				'abort',
				() => {
					if (services.value?.dependencySignal === signal) services.value = undefined;
				},
				{ once: true },
			);
			context.self.readiness.set({ state: 'ready' });
		},
	);
};
