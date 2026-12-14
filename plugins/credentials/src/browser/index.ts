import { localized } from '../../../../shared/browser/i18n/messages.js';
import { attachPluginStylesheet } from '../../../../shared/browser/styles/plugin-stylesheet.mjs';
import { KeyRound } from '@lucide/vue';
import { defineAsyncComponent, defineComponent, h } from 'vue';
import type { PluginModuleApi, PluginWindowProps } from 'nexus-terminal/browser';
import { CredentialsClient } from './credentials-client-api.js';
import { messages } from './messages.js';
import CredentialsTile from './CredentialsTile.vue';
import './credentials.css';

export const activate: PluginModuleApi['activate'] = (context) => {
	context.app.log.registerMessages({ en: messages.en.notices, zh: messages.zh.notices });
	const client = new CredentialsClient(context);

	attachPluginStylesheet(context, import.meta.url);

	function preload() {
		return import('./CredentialsApp.vue');
	}

	const App = defineAsyncComponent(async () => {
		const { default: App } = await preload();
		context.signal.throwIfAborted();
		return App;
	});

	const component = defineComponent({
		props: ['context', 'view'],

		setup(props: PluginWindowProps) {
			return () => h(App, { ...props, runtime: client });
		},
	});
	context.provide('credentials', client.service);
	context.contribute({
		applications: [
			{
				id: 'main',
				icon: KeyRound,

				label: (locale) => localized(messages, locale).title,

				component,
				preload,
				tile: { component: CredentialsTile },
				scrollbarGutter: 'stable',
			},
		],
	});
	context.self.readiness.set({ state: 'ready' });
};
