import { localized } from '../../../../shared/browser/i18n/messages.js';
import { attachPluginStylesheet } from '../../../../shared/browser/styles/plugin-stylesheet.mjs';
import { Fingerprint } from '@lucide/vue';
import type { PluginModuleApi } from 'nexus-terminal/browser';
import { defineAsyncComponent } from 'vue';
import { messages, notices } from './messages.js';

export const activate: PluginModuleApi['activate'] = (context) => {
	context.app.log.registerMessages(notices);
	attachPluginStylesheet(context, import.meta.url);

	const preload = () => import('./PasskeyApp.vue');

	context.contribute({
		applications: [
			{
				id: 'main',
				icon: Fingerprint,

				label: (locale) => localized(messages, locale).title,

				component: defineAsyncComponent(preload),
				preload,
				scrollMode: 'content',
				defaultWindowSize: { width: 540, height: 400 },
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
