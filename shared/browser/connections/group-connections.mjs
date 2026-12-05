export function groupConnections(items, tagsOf) {
	const groups = new Map();
	for (const item of items) {
		const tags = tagsOf(item);
		for (const tag of tags.length ? tags : ['']) {
			const group = groups.get(tag);
			if (group) group.push(item);
			else groups.set(tag, [item]);
		}
	}
	return new Map([...groups].sort(([first], [second]) => (!first ? 1 : !second ? -1 : first.localeCompare(second))));
}
