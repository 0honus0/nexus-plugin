/** Contribution labels can be resolved before the plugin has a mounted view. */
export function localized<T extends Record<string, unknown> & { en: unknown }>(messages: T, locale = 'en'): T[keyof T] {
	const language = locale.split('-', 1)[0];
	const key = Object.hasOwn(messages, locale) ? locale : Object.hasOwn(messages, language) ? language : 'en';
	return messages[key as keyof T];
}
