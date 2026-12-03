import type { DefineComponent, InjectionKey } from 'vue';

type TabsView = InstanceType<typeof import('./WorkspaceSessionTabs.vue').default>;

export type WorkspaceTabsComponent = DefineComponent<Omit<TabsView['$props'], 'terminalPane'>>;

export const workspaceSessionTabsKey: InjectionKey<{
	component: WorkspaceTabsComponent;
	preload(): Promise<unknown>;
}> = Symbol('workspace-session-tabs');
