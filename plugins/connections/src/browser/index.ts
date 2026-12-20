import { localized } from './locale.js';

import { Server } from '@lucide/vue';
import { nextTick, defineAsyncComponent, defineComponent, h, provide } from 'vue';
import type { PluginApplicationTileProps, PluginModuleApi, PluginWindowProps } from 'nexus-terminal/browser';
import { ConnectionsClient } from './connections-client-api.js';
import { connectionsKey } from './connections-view.js';
import { messages } from './messages.js';
import ConnectionsTile from './ConnectionsTile.vue';
import './connections.css';

export const activate: PluginModuleApi['activate'] = async (context) => {
	context.app.log.registerMessages({
		en: messages.en.notices,
		zh: messages.zh.notices,
	});
	const client = new ConnectionsClient(context);

	let appModule: Promise<typeof import('./ConnectionsApp.vue')> | undefined;

	function preload() {
		context.signal.throwIfAborted();
		return (appModule ??= import('./ConnectionsApp.vue').catch((cause: unknown) => {
			appModule = undefined;
			throw cause;
		}));
	}

	const App = defineAsyncComponent(async () => {
		const { default: App } = await preload();
		context.signal.throwIfAborted();
		return App;
	});

	const { ui } = client;
	const component = defineComponent({
		props: ['context', 'view'],

		setup(props: PluginWindowProps) {
			provide(connectionsKey, client);
			return () => (ui.value ? h(App, { ...props, ui: ui.value }) : null);
		},
	});

	// 首屏卡片随贡献一起就绪，窗口组件继续在打开时加载。
	const tile = defineComponent({
		props: ['context', 'view', 'size', 'open'],

		setup(props: PluginApplicationTileProps) {
			return () => h(ConnectionsTile, { ...props, runtime: client });
		},
	});

	context.provide('connections', client.service);
	const application = {
		id: 'main',

		label: (locale?: string) => localized(messages, locale).title,

		icon: Server,
		component,
		tile: { component: tile },
		scrollbarGutter: 'stable',
	} as const;
	context.contribute({ applications: [{ ...application, preload }] });
	await client.refresh().catch((cause) => client.report(cause, undefined, false));
	context.signal.throwIfAborted();
	context.use({ ui: ['@nexus-terminal/ui', 'catalog'], network: ['@nexus-terminal/utils', 'network'] }, (scope) => {
		client.network.value = scope.plugin.network;
		ui.value = scope.plugin.ui;
		scope.signal.addEventListener(
			'abort',
			() => {
				client.network.value = undefined;
				ui.value = undefined;
			},
			{ once: true },
		);
		scope.onDispose(() => nextTick());
		context.self.readiness.set({ state: 'ready' });
	});
};
