export function groupConnections<Item>(
	items: readonly Item[],
	tagsOf: (item: Item) => readonly string[],
): ReadonlyMap<string, readonly Item[]>;
