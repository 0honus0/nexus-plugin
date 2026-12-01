import { attachPluginStylesheet } from '../../../../shared/browser/plugin-stylesheet.mjs';
import { Fingerprint } from '@lucide/vue';
import type { PluginModuleApi } from 'nexus-terminal/browser';
import { defineAsyncComponent } from 'vue';
import { messages, notices } from './messages.js';
import PasskeyTile from './PasskeyTile.vue';

export const activate: PluginModuleApi['activate'] = (context) => {
	context.app.log.registerMessages(notices);
	attachPluginStylesheet(context, import.meta.url);

	const preload = () => import('./PasskeyApp.vue');

	context.contribute({
		applications: [
			{
				id: 'main',
				icon: Fingerprint,

				label: (locale) => (locale?.startsWith('zh') ? messages.zh.title : messages.en.title),

				component: defineAsyncComponent(preload),
				preload,
				tile: { component: PasskeyTile, showAtIconSize: true },
				scrollMode: 'window',
			},
		],
		login: [
			{
				id: 'passkey',
				label: 'Passkey',
				icon: Fingerprint,

				async start(action) {
					const { signInWithPasskey, reportPasskeyFailure } = await import('./passkey-client-api.js');
					try {
						await signInWithPasskey(action);
					} catch (cause) {
						reportPasskeyFailure(context, cause, action.signal);
					}
				},
			},
		],
	});
	context.self.readiness.set({ state: 'ready' });
};
