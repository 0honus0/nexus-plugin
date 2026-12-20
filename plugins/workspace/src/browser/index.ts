import { workspaceServicesKey, type WorkspaceServices } from './workspace-services.js';

import { defineAsyncComponent, defineComponent, h, nextTick, provide, shallowRef, type Component } from 'vue';
import { SquareTerminal } from '@lucide/vue';

import type { PluginModuleApi, PluginWindowProps } from 'nexus-terminal/browser';
import { useWorkspaceI18n, registerWorkspaceNotices, workspaceTitle } from './workspace-i18n.js';
import { workspaceSessionTabsKey, type WorkspaceTabsComponent } from './workspace-session-tabs-key.js';
import WorkspaceTile from './WorkspaceTile.vue';
import WorkspaceLoading from './WorkspaceLoading.vue';
import 'dockview-vue/dist/styles/dockview.css';
import './workspace.css';

export const activate: PluginModuleApi['activate'] = (context) => {
	registerWorkspaceNotices(context);

	const services = shallowRef<WorkspaceServices>();

	function preload() {
		context.signal.throwIfAborted();
		return Promise.all([import('./WorkspaceApp.vue'), import('./presentation/workspace-layout-state.js')]);
	}

	async function preloadTabs() {
		context.signal.throwIfAborted();
		return Promise.all([import('./WorkspaceSessionTabs.vue'), import('./catalog/workspace-catalog.js')]);
	}

	async function preloadTerminalTabs() {
		context.signal.throwIfAborted();
		return Promise.all([
			import('./SessionPane.vue'),
			import('./appearance/workspace-background.js'),
			import('./commands/command-targets.js'),
			preloadTabs(),
		]);
	}

	const sessionTabs = defineAsyncComponent<WorkspaceTabsComponent>({
		async loader() {
			const [{ default: Tabs }, { WorkspaceCatalog, workspaceCatalogKey }] = await preloadTabs();
			context.signal.throwIfAborted();
			const catalog = new WorkspaceCatalog(context);
			return defineComponent({
				inheritAttrs: false,

				setup(_, { attrs }) {
					provide(workspaceCatalogKey, catalog);
					return () => h(Tabs as Component, attrs);
				},
			}) as WorkspaceTabsComponent;
		},

		loadingComponent: WorkspaceLoading,
		delay: 0,
	});

	const terminalTabs = defineAsyncComponent<WorkspaceTabsComponent>({
		async loader() {
			const [
				{ default: SessionPane },
				{ WorkspaceBackground, workspaceBackgroundKey, provideBackgroundView },
				{ CommandTargets, commandTargetsKey },
			] = await preloadTerminalTabs();
			context.signal.throwIfAborted();
			const background = new WorkspaceBackground(context);
			return defineComponent({
				props: ['view'],
				inheritAttrs: false,

				setup({ view }: Pick<PluginWindowProps, 'view'>, { attrs }) {
					provide(workspaceBackgroundKey, background);
					provideBackgroundView(view, background);
					provide(commandTargetsKey, new CommandTargets());
					return () => h(sessionTabs as Component, { ...attrs, view, terminalPane: SessionPane });
				},
			}) as WorkspaceTabsComponent;
		},

		loadingComponent: WorkspaceLoading,
		delay: 0,
	});

	const WorkspaceView = defineAsyncComponent({
		async loader() {
			const [{ default: App }, { WorkspaceLayoutState, workspaceLayoutStateKey }] = await preload();
			context.signal.throwIfAborted();
			const layouts = new WorkspaceLayoutState(context);
			return defineComponent({
				props: ['context', 'view'],

				setup(props: PluginWindowProps) {
					const i18n = useWorkspaceI18n();

					provide(workspaceServicesKey, services);
					provide(workspaceSessionTabsKey, { component: terminalTabs, preload: preloadTerminalTabs });
					provide(workspaceLayoutStateKey, layouts);
					return () => (services.value ? h(App, { ...props, ctx: context, i18n }) : null);
				},
			});
		},

		loadingComponent: WorkspaceLoading,
		delay: 0,
	});

	context.contribute({
		applications: [
			{
				id: 'main',
				label: workspaceTitle,
				component: WorkspaceView,
				scrollMode: 'content',
				tile: { component: WorkspaceTile },
				icon: SquareTerminal,
				preload,
				defaultWindowSize: { width: 1080, height: 700 },
			},
		],
	});
	context.use({ ui: ['@nexus-terminal/ui', 'catalog'], network: ['@nexus-terminal/utils', 'network'] }, (scope) => {
		scope.signal.throwIfAborted();
		scope.signal.addEventListener(
			'abort',
			() => {
				services.value = undefined;
			},
			{ once: true },
		);
		scope.onDispose(() => nextTick());
		services.value = scope.plugin;
		context.self.readiness.set({ state: 'ready' });
	});
};
