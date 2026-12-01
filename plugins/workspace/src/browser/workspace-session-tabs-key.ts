import type { InjectionKey } from 'vue';

export type WorkspaceTabsComponent = typeof import('./WorkspaceSessionTabs.vue').default;

export const workspaceSessionTabsKey: InjectionKey<{
	component: WorkspaceTabsComponent;
	preload(): Promise<unknown>;
}> = Symbol('workspace-session-tabs');
