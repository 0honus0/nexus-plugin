import type { CatalogUiApi } from '@nexus-terminal/ui/ui-api';
import { localized } from './locale.js';

import { KeyRound } from '@lucide/vue';
import { nextTick, shallowRef, defineAsyncComponent, defineComponent, h } from 'vue';
import type { PluginModuleApi, PluginWindowProps } from 'nexus-terminal/browser';
import { CredentialsClient } from './credentials-client-api.js';
import { messages } from './messages.js';
import CredentialsTile from './CredentialsTile.vue';
import './credentials.css';

export const activate: PluginModuleApi['activate'] = (context) => {
	context.app.log.registerMessages({ en: messages.en.notices, zh: messages.zh.notices });
	const client = new CredentialsClient(context);

	function preload() {
		return import('./CredentialsApp.vue');
	}

	const App = defineAsyncComponent(async () => {
		const { default: App } = await preload();
		context.signal.throwIfAborted();
		return App;
	});

	const ui = shallowRef<CatalogUiApi>();
	const component = defineComponent({
		props: ['context', 'view'],

		setup(props: PluginWindowProps) {
			return () => (ui.value ? h(App, { ...props, runtime: client, ui: ui.value }) : null);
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
	context.use({ ui: ['@nexus-terminal/ui', 'catalog'] }, (scope) => {
		ui.value = scope.plugin.ui;
		scope.signal.addEventListener(
			'abort',
			() => {
				ui.value = undefined;
			},
			{ once: true },
		);
		scope.onDispose(() => nextTick());
		context.self.readiness.set({ state: 'ready' });
	});
};
