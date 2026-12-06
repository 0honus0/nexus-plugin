import { Palette } from '@lucide/vue';
import { useStorage, useStyleTag } from '@vueuse/core';
import type { PluginModuleApi, PluginWindowProps } from 'nexus-terminal/browser';
import { defineComponent, h, watchEffect } from 'vue';
import { attachPluginStylesheet } from '../../../../shared/browser/styles/plugin-stylesheet.mjs';
import { notices, themeMessages } from './messages.js';
import ThemeApp from './ThemeApp.vue';
import { defaultProfiles, modes, readProfiles, type ThemeProfiles } from './theme-preferences.js';
import { profileStyles, themeTokens } from './theme-styles.js';

export const activate: PluginModuleApi['activate'] = (context) => {
	context.app.log.registerMessages(notices);
	attachPluginStylesheet(context, import.meta.url);
	const profiles = useStorage<ThemeProfiles>('nexus.theme.profiles', defaultProfiles, undefined, {
		flush: 'sync',
		writeDefaults: false,
		serializer: { read: readProfiles, write: JSON.stringify },

		onError() {
			context.app.log.report({ level: 'warn', code: 'THEME_STORAGE_FAILED', userVisible: true });
		},
	});
	const style = useStyleTag('');
	watchEffect(() => {
		style.css.value = profileStyles(profiles.value);
	});

	const component = defineComponent({
		props: ['context', 'view'],

		setup({ view }: PluginWindowProps) {
			return () =>
				h(ThemeApp, {
					modelValue: profiles.value,

					'onUpdate:modelValue': (value: ThemeProfiles) => {
						if (!view.signal.aborted) profiles.value = value;
					},
				});
		},
	});
	context.contribute({
		applications: [
			{
				id: 'main',

				label: (locale) => themeMessages(locale).title,

				icon: Palette,
				component,
				scrollMode: 'window',
				defaultWindowSize: { width: 600, height: 700 },
			},
		],
		themes: modes.map((mode) => ({
			id: mode,

			label: (locale?: string) => themeMessages(locale).custom[mode],

			mode,
			tokens: themeTokens(mode),
		})),
	});
	context.self.readiness.set({ state: 'ready' });
};
