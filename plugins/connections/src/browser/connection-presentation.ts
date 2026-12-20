export function suggestedConnectionName(value: string, suffix = ''): string {
	// Match the form's UTF-16 limit without splitting a surrogate pair.
	return value.slice(0, 120 - suffix.length).replace(/[\uD800-\uDBFF]$/u, '') + suffix;
}
