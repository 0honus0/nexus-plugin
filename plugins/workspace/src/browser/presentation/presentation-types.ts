import type { Component } from 'vue';
import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
import type { SessionInfo } from '../../shared/workspace-types';
import type { WorkspacePane, WorkspaceTool } from '../../shared/workspace-layout-types';
import type { FileManagerOpenFile } from '../file-manager-api';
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
	openFile?: FileManagerOpenFile;
	busy(value: boolean): void;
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
	navigation: { placement: 'side' | 'bottom'; items: string[] };
}

export interface PresentationItem {
	id: WorkspaceTool;
	kind: 'region' | 'tool';
	component: Component;
	className?: string;
	props: () => Record<string, unknown>;
}

export interface NavigationItem {
	id: string;
	label: string;
	icon: Component;
	disabled?: boolean;
	active?: boolean;
	loading?: boolean;
	run: () => void;
	items?: { id: string; label: string; icon?: Component }[];
	select?: (id: string) => void;
}
