import { computed, type Ref } from 'vue';
import { createI18n } from 'vue-i18n';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { messages as baseMessages } from './messages.js';
import { suspendedSessionMessages } from './suspended-session-messages';

const messages = {
	en: { ...baseMessages.en, suspendedSession: suspendedSessionMessages.en },
	'zh-CN': { ...baseMessages['zh-CN'], suspendedSession: suspendedSessionMessages['zh-CN'] },
};

function notices(errors: Record<string, unknown>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(errors).filter(
			(entry): entry is [string, string] => typeof entry[1] === 'string' && /^[A-Z][A-Z0-9_]*$/u.test(entry[0]),
		),
	);
}

export function registerWorkspaceNotices(ctx: PluginContextApi): void {
	ctx.app.log.registerMessages({
		en: notices(messages.en.errors),
		zh: notices(messages['zh-CN'].errors),
	});
}

function workspaceLanguage(locale: string) {
	return locale.startsWith('zh') ? 'zh-CN' : 'en';
}

export function workspaceTitle(locale = 'en'): string {
	return messages[workspaceLanguage(locale)].title;
}

export class WorkspaceI18n {
	readonly #i18n = createI18n({ legacy: false, locale: 'en', fallbackLocale: 'en', messages });
	readonly language;
	readonly title;

	constructor(locale: Readonly<Ref<string>>) {
		this.language = computed(() => workspaceLanguage(locale.value));
		this.title = computed(() => this.t('title'));
	}

	readonly t = (key: string, params: Record<string, string | number> = {}) =>
		this.#i18n.global.t(key, params, { locale: this.language.value });

	readonly n = (value: number) => this.#i18n.global.n(value, { locale: this.language.value });

	readonly dispose = () => this.#i18n.dispose();
}
