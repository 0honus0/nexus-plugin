import { attachPluginStylesheet } from '../../../../shared/browser/plugin-stylesheet.mjs';
import { ShieldCheck } from '@lucide/vue';
import type { PluginModuleApi } from 'nexus-terminal/browser';
import { defineAsyncComponent } from 'vue';
import OidcTile from './OidcTile.vue';
import { messages, notices } from './messages.js';
import { finishOidcBinding, reportOidcFailure, signInWithOidc } from './oidc-client-api.js';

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
				tile: { component: OidcTile, showAtIconSize: true },
				component: defineAsyncComponent(preload),
				preload,
				defaultWindowSize: { width: 840, height: 700 },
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
			},
		],
	});
	context.self.readiness.set({ state: 'ready' });
	void finishOidcBinding(context);
	const url = new URL(location.href);
	if (url.pathname === '/login' && url.searchParams.get('oidc') === 'failed') {
		url.searchParams.delete('oidc');
		history.replaceState(history.state, '', url);
		reportOidcFailure(context, new Error('OIDC_LOGIN_FAILED'));
	}
};
