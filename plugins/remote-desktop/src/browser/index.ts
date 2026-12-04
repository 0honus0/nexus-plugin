import { attachPluginStylesheet } from '../../../../shared/browser/styles/plugin-stylesheet.mjs';
import { defineAsyncComponent, defineComponent, h, onScopeDispose, shallowRef, type ShallowRef } from 'vue';
import { Monitor } from '@lucide/vue';
import type { PluginModuleApi, PluginWindowApi, PluginWindowProps } from 'nexus-terminal/browser';
import type { ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
import RemoteDesktopTile from './RemoteDesktopTile.vue';
import { messages } from './messages';
import './desktop.css';

export const activate: PluginModuleApi['activate'] = (context) => {
	context.app.log.registerMessages({
		en: { ...messages.en.errors, ...messages.en.notices },
		zh: { ...messages.zh.errors, ...messages.zh.notices },
	});
	attachPluginStylesheet(context, import.meta.url);

	type OpenRequest = { id: string };
	const pending: OpenRequest[] = [];
	const desktops = new Map<
		PluginWindowApi,
		{ request: ShallowRef<OpenRequest | undefined>; target?: string; creating: boolean }
	>();
	const services = shallowRef<{ connections: ConnectionsClientApi; credentials: CredentialsClientApi }>();
	const App = defineAsyncComponent(() => import('./DesktopApp.vue'));
	const component = defineComponent({
		props: ['context', 'view'],

		setup(props: PluginWindowProps) {
			const request = shallowRef<OpenRequest | undefined>(pending.shift());
			const desktop = { request, target: undefined as string | undefined, creating: false };
			desktops.set(props.view, desktop);
			onScopeDispose(() => desktops.delete(props.view));
			return () =>
				services.value
					? h(App, {
							...props,
							...services.value,
							request: request.value,

							onRequestHandled(handled) {
								if (request.value === handled) request.value = undefined;
							},

							onTargetChanged(target) {
								desktop.target = target;
							},

							onCreationChanged(creating) {
								desktop.creating = creating;
							},
						})
					: null;
		},
	});
	context.contribute({
		applications: [
			{
				id: 'main',

				label: (locale?: string) => (locale === 'zh' ? messages.zh.title : messages.en.title),

				icon: Monitor,
				component,
				tile: { component: RemoteDesktopTile, showAtIconSize: true },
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
		({ plugin, onDispose }) => {
			services.value = plugin;
			const unregister = plugin.connections.registerDesktopOpener((id) => {
				const windows = [...desktops].filter(([view]) => !view.signal.aborted);
				const existing = windows.find(
					([, desktop]) => desktop.target === id || desktop.request.value?.id === id,
				);
				if (existing) {
					existing[0].focus();
					return;
				}
				if (pending.some((request) => request.id === id)) return;
				const next = { id };
				const idle = windows.find(
					([, desktop]) => !desktop.target && !desktop.request.value && !desktop.creating,
				);
				if (idle) {
					idle[1].request.value = next;
					idle[0].focus();
					return;
				}
				pending.push(next);
				try {
					context.app.windows.open('main');
				} catch (cause) {
					const index = pending.indexOf(next);
					if (index !== -1) pending.splice(index, 1);
					throw cause;
				}
			});
			onDispose(() => {
				services.value = undefined;
				pending.length = 0;
				unregister();
			});
			context.self.readiness.set({ state: 'ready' });
		},
	);
};
