/** Contribution labels can be resolved before the plugin has a mounted view. */
export function localized<T extends Record<string, unknown> & { en: unknown }>(messages: T, locale = 'en'): T[keyof T] {
	const language = locale.split('-', 1)[0];
	const key = Object.hasOwn(messages, locale) ? locale : Object.hasOwn(messages, language) ? language : 'en';
	return messages[key as keyof T];
}

/** Only stable notice codes belong in the host's log dictionary. */
export function errorNotices(errors: Record<string, unknown>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(errors).filter(
			(entry): entry is [string, string] => typeof entry[1] === 'string' && /^[A-Z][A-Z0-9_]*$/u.test(entry[0]),
		),
	);
}
