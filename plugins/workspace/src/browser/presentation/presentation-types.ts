import type { Component, InjectionKey, Ref } from 'vue';
import type { PluginContextApi, PluginWindowApi, WindowAction } from 'nexus-terminal/browser';
import type { SessionInfo } from '../../shared/workspace-types';
import type { WorkspacePane, WorkspaceTool } from '../../shared/workspace-layout-types';
import type { SshRecovery } from '../use-ssh-recovery';
import type { SessionTransport } from '../use-session-transport';
import type { TerminalInput } from '../terminal/terminal-input';
import type { WorkspaceI18n } from '../workspace-i18n';

export type { WorkspaceTool } from '../../shared/workspace-layout-types';

export interface PresentationContext {
	ctx: PluginContextApi;
	view: PluginWindowApi;
	i18n: WorkspaceI18n;
	session: SessionInfo;
	host?: string;
	active: boolean;
	transport: SessionTransport;
	recovery: SshRecovery;
	input: TerminalInput;
}

export interface PresentationProfile {
	regions: WorkspacePane[];
	initialRegions?: WorkspacePane[];
	primary: WorkspacePane;
	direction: 'right' | 'below';
	defaultScales?: Partial<Record<WorkspacePane, number>>;
	positions?: Partial<
		Record<
			WorkspacePane,
			{
				reference: WorkspacePane;
				direction: 'left' | 'right' | 'above' | 'below';
				width?: number;
				height?: number;
			}
		>
	>;
	tools: Partial<
		Record<WorkspaceTool, { presentation: 'sheet' | 'bottom'; defaultOpen: boolean; remember?: boolean }>
	>;
}

export interface PresentationItem {
	id: WorkspaceTool;
	kind: 'region' | 'tool';
	component: Component;
	className?: string;
	props: () => Record<string, unknown>;
}

export interface NavigationItem extends WindowAction {
	readonly icon: Component;
	readonly active?: boolean;
	run?(menuId?: string): void;
}

export const windowToolsKey: InjectionKey<Readonly<Ref<readonly NavigationItem[]>>> = Symbol('workspace-window-tools');

export const keyboardOpenKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol('workspace-keyboard-open');
