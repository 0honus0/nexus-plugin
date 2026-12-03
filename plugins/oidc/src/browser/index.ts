import { attachPluginStylesheet } from '../../../../shared/browser/styles/plugin-stylesheet.mjs';
import { ShieldCheck } from '@lucide/vue';
import type { PluginModuleApi } from 'nexus-terminal/browser';
import { defineAsyncComponent } from 'vue';
import { messages, notices } from './messages.js';
import { finishOidcBindingCallback, reportOidcFailure, resumeOidcSignIn, signInWithOidc } from './oidc-client-api.js';

export const activate: PluginModuleApi['activate'] = (context) => {
	context.app.log.registerMessages(notices);
	attachPluginStylesheet(context, import.meta.url);

	const preload = () => import('./OidcApp.vue');

	context.contribute({
		applications: [
			{
				id: 'main',
				icon: ShieldCheck,
				label: messages.en.title,
				component: defineAsyncComponent(preload),
				preload,
				defaultWindowSize: { width: 680, height: 700 },
				scrollMode: 'window',
			},
		],
		login: [
			{
				id: 'oidc',
				label: 'OpenID Connect',
				icon: ShieldCheck,

				async start(action) {
					try {
						await signInWithOidc(action);
					} catch (cause) {
						reportOidcFailure(context, cause, action.signal);
					}
				},

				async resume(action, query) {
					try {
						await resumeOidcSignIn(action, query);
					} catch (cause) {
						reportOidcFailure(context, cause, action.signal);
					}
				},
			},
		],
	});
	context.self.readiness.set({ state: 'ready' });
	finishOidcBindingCallback(context);
};
