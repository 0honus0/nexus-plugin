import { attachPluginStylesheet } from '../../../../shared/browser/styles/plugin-stylesheet.mjs';
import { Server } from '@lucide/vue';
import { defineAsyncComponent, defineComponent, h, provide, ref } from 'vue';
import type { PluginApplicationTileProps, PluginModuleApi, PluginWindowProps } from 'nexus-terminal/browser';
import { ConnectionsClient } from './connections-client-api.js';
import { connectionsKey } from './connections-view.js';
import { messages } from './messages.js';
import ConnectionsTile from './ConnectionsTile.vue';
import './connections.css';

export const activate: PluginModuleApi['activate'] = async (context) => {
	context.app.log.registerMessages({
		en: { ...messages.en.test.errors, ...messages.en.notices },
		zh: { ...messages.zh.test.errors, ...messages.zh.notices },
	});
	const client = new ConnectionsClient(context);
	const label = ref('Connections');

	attachPluginStylesheet(context, import.meta.url);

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

	const component = defineComponent({
		props: ['context', 'view'],

		setup(props: PluginWindowProps) {
			provide(connectionsKey, client);
			return () => h(App, { ...props, label });
		},
	});

	// 首屏卡片随贡献一起就绪，窗口组件继续在打开时加载。
	const tile = defineComponent({
		props: ['context', 'view', 'size', 'open'],

		setup(props: PluginApplicationTileProps) {
			return () => h(ConnectionsTile, { ...props, runtime: client, label });
		},
	});

	context.provide('connections', client);
	const application = {
		id: 'main',
		label,
		icon: Server,
		component,
		tile: { component: tile, showAtIconSize: true },
		scrollbarGutter: 'stable',
	} as const;
	context.contribute({ applications: [{ ...application, preload }] });
	await client.refresh().catch((cause) => client.report(cause, undefined, false));
	context.signal.throwIfAborted();
	context.self.readiness.set({ state: 'ready' });
};
