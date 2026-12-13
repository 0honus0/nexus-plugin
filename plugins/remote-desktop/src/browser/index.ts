import { localized } from '../../../../shared/browser/i18n/messages.js';
import { attachPluginStylesheet } from '../../../../shared/browser/styles/plugin-stylesheet.mjs';
import { defineAsyncComponent, defineComponent, h, shallowRef } from 'vue';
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
	attachPluginStylesheet(context, import.meta.url);

	const services = shallowRef<{
		connections: ConnectionsClientApi;
		credentials: CredentialsClientApi;
		dependencySignal: AbortSignal;
	}>();
	const App = defineAsyncComponent(() => import('./DesktopApp.vue'));
	const component = defineComponent({
		props: ['context', 'view'],

		setup(props: PluginWindowProps) {
			return () => (services.value ? h(App, { ...props, ...services.value }) : null);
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
			connections: ['@nexus-terminal/connections', 'connections'],
			credentials: ['@nexus-terminal/credentials', 'credentials'],
		},
		({ plugin, signal }) => {
			signal.throwIfAborted();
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
