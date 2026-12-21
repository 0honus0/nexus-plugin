import { errorNotices, localized } from './locale.js';
import { useI18n } from 'vue-i18n';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { fileBrowserMessages as messages } from './file-browser-messages.js';
import { messages as editor } from './messages.js';

const notices = {
	en: { ...errorNotices(messages.en.errors), ...editor.en.notices },
	zh: { ...errorNotices(messages.zh.errors), ...editor.zh.notices },
};

export function fileNotice(code: string | number, language: string): string | undefined {
	const errors: Record<string, string> = localized(notices, language);
	return Object.hasOwn(errors, code) ? errors[code] : undefined;
}

export function registerFileNotices(context: PluginContextApi): void {
	context.app.log.registerMessages(notices);
}

export function useFileManagerI18n() {
	const { locale: language, t, n } = useI18n({ useScope: 'local', messages });
	return { language, t, n };
}

export type FileManagerI18n = ReturnType<typeof useFileManagerI18n>;
