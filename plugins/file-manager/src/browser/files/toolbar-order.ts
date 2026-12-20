import type { Component } from 'vue';

export interface ToolbarAction {
	id: string;
	icon: Component;
	label: string;
	hidden?: boolean;
	disabled?: boolean;
	loading?: boolean;
	pressed?: boolean;
	write?: boolean;
	run?: () => unknown;
}

/** Prefer the caller's known IDs, append new actions in declaration order. */
export function orderedActions<T extends { id: string }>(actions: T[], order?: readonly string[]): T[] {
	if (!order?.length) return actions;
	const remaining = new Map(actions.map((action) => [action.id, action]));
	const result: T[] = [];
	for (const id of order) {
		const item = remaining.get(id);
		if (item) result.push(item);
		remaining.delete(id);
	}
	return result.concat([...remaining.values()]);
}

/** Touch-only and temporarily hidden actions keep their slots on other devices. */
export function moveAction(actions: { id: string; hidden?: boolean }[], from: number, to: number) {
	const visible = actions.filter((action) => !action.hidden);
	if (from === to || !visible[from] || !visible[to]) return;
	visible.splice(to, 0, ...visible.splice(from, 1));
	let index = 0;
	return actions.map((action) => (action.hidden ? action.id : visible[index++].id));
}
