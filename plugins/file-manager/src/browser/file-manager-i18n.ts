import { computed, type Ref } from 'vue';
import { createI18n } from 'vue-i18n';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { fileBrowserMessages } from './file-browser-messages.js';
import { messages } from './messages.js';

export class FileManagerI18n {
	readonly #i18n = createI18n({ legacy: false, locale: 'en', fallbackLocale: 'en', messages: fileBrowserMessages });
	readonly language;

	constructor(locale: Readonly<Ref<string>>) {
		this.language = computed(() => (locale.value.startsWith('zh') ? 'zh-CN' : 'en'));
	}

	readonly t = (key: string, params: Record<string, string | number> = {}) =>
		this.#i18n.global.t(key, params, { locale: this.language.value });

	readonly n = (value: number) => this.#i18n.global.n(value, { locale: this.language.value });

	readonly dispose = () => this.#i18n.dispose();
}

export function registerFileNotices(context: PluginContextApi): void {
	const notices = (errors: Record<string, unknown>) =>
		Object.fromEntries(
			Object.entries(errors).filter(
				(entry): entry is [string, string] =>
					typeof entry[1] === 'string' && /^[A-Z][A-Z0-9_]*$/u.test(entry[0]),
			),
		);

	context.app.log.registerMessages({
		en: { ...notices(fileBrowserMessages.en.errors), ...messages.en.notices },
		zh: { ...notices(fileBrowserMessages['zh-CN'].errors), ...messages.zh.notices },
	});
}
