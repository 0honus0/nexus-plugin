import { localized, errorNotices } from '../../../../shared/browser/i18n/messages.js';
import { useI18n } from 'vue-i18n';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { messages as baseMessages } from './messages.js';
import { suspendedSessionMessages } from './suspended-session-messages';

const messages = {
	en: { ...baseMessages.en, suspendedSession: suspendedSessionMessages.en },
	zh: { ...baseMessages.zh, suspendedSession: suspendedSessionMessages.zh },
};

export function registerWorkspaceNotices(ctx: PluginContextApi): void {
	ctx.app.log.registerMessages({ en: errorNotices(messages.en.errors), zh: errorNotices(messages.zh.errors) });
}

export function workspaceTitle(locale?: string): string {
	return localized(messages, locale).title;
}

export function useWorkspaceI18n() {
	const { locale: language, t, n } = useI18n({ useScope: 'local', messages });
	return { language, t, n };
}

export type WorkspaceI18n = ReturnType<typeof useWorkspaceI18n>;
