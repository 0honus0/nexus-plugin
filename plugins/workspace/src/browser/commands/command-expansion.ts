import { CommandInputSchema } from '../../shared/workspace-catalog-types';

const variable = /\$\{([\w.-]+)\}/g;

export const commandVariables = (command: string) => [
	...new Set([...command.matchAll(variable)].map((match) => match[1]!)),
];

/** Stop before allocating an oversized preview. Replacements are literal, never new templates. */
export function expandCommand(command: string, values: Record<string, string>): string | undefined {
	const limit = CommandInputSchema.shape.command.maxLength!;
	let result = '';
	let offset = 0;
	for (const match of command.matchAll(variable)) {
		const value = values[match[1]] ?? match[0];
		if (result.length + match.index - offset + value.length > limit) return;
		result += command.slice(offset, match.index) + value;
		offset = match.index + match[0].length;
	}
	if (result.length + command.length - offset > limit) return;
	return result + command.slice(offset);
}
