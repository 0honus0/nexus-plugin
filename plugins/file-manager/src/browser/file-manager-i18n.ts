import { errorNotices } from '../../../../shared/browser/i18n/messages.js';
import { useI18n } from 'vue-i18n';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { fileBrowserMessages as messages } from './file-browser-messages.js';
import { messages as editor } from './messages.js';

export function registerFileNotices(context: PluginContextApi): void {
	context.app.log.registerMessages({
		en: { ...errorNotices(messages.en.errors), ...editor.en.notices },
		zh: { ...errorNotices(messages.zh.errors), ...editor.zh.notices },
	});
}

export function useFileManagerI18n() {
	const { locale: language, t, n } = useI18n({ useScope: 'local', messages });
	return { language, t, n };
}

export type FileManagerI18n = ReturnType<typeof useFileManagerI18n>;
