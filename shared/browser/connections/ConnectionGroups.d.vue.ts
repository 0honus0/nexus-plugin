import type { DefineComponent, VNodeChild } from 'vue';

declare const ConnectionGroups: DefineComponent<{
	groups: ReadonlyMap<string, readonly unknown[]>;
	ungrouped: string;
	query: string;
	formatCount: (count: number) => string;
	keepOpen?: readonly string[];
}> &
	(new () => { $slots: { default(props: { tag: string }): VNodeChild } });

export default ConnectionGroups;
