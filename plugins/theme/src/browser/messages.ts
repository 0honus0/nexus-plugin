export const messages = {
	en: {
		title: 'Theme',
		custom: { light: 'Custom Light', dark: 'Custom Dark' },
		mode: { light: 'Light', dark: 'Dark' },
		profile: 'Theme to edit',
		apply: 'Choose {theme} in Settings → Appearance → Theme source to apply these changes.',
		reset: 'Restore defaults',
		palette: 'Colors',
		corners: 'Corner radius',
		picker: 'Pick {color}',
		colors: {
			primary: 'Accent',
			desktop: 'Desktop tint',
			background: 'Background',
			surface: 'Panels',
			titlebar: 'Window title bar',
			text: 'Text',
			muted: 'Secondary text',
			border: 'Borders',
		},
		radii: { controls: 'Controls', cards: 'Cards', windows: 'Windows', dialogs: 'Dialogs' },
	},
	zh: {
		title: '主题',
		custom: { light: '自定义浅色', dark: '自定义深色' },
		mode: { light: '浅色', dark: '深色' },
		profile: '编辑主题',
		apply: '在「设置 → 外观 → 主题来源」选择「{theme}」即可应用这些调整。',
		reset: '恢复默认',
		palette: '配色',
		corners: '圆角',
		picker: '选取{color}',
		colors: {
			primary: '主色',
			desktop: '桌面底色',
			background: '背景',
			surface: '面板',
			titlebar: '窗口标题栏',
			text: '正文',
			muted: '次要文字',
			border: '边框',
		},
		radii: { controls: '控件', cards: '卡片', windows: '窗口', dialogs: '弹窗' },
	},
};

const translations = new Map(Object.entries(messages));

export function themeMessages(locale = 'en') {
	return translations.get(locale.split('-', 1)[0]) ?? messages.en;
}

export const notices = {
	en: { THEME_STORAGE_FAILED: 'Could not save theme preferences on this device.' },
	zh: { THEME_STORAGE_FAILED: '无法在此设备保存主题偏好。' },
};
