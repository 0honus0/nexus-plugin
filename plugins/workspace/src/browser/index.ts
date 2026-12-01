import { attachPluginStylesheet } from '../../../../shared/browser/plugin-stylesheet.mjs';
import {
	computed,
	defineAsyncComponent,
	defineComponent,
	h,
	onScopeDispose,
	provide,
	shallowReactive,
	type Component,
} from 'vue';
import { SquareTerminal } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import type { PluginModuleApi, PluginWindowProps } from 'nexus-terminal/browser';
import { WorkspaceI18n, registerWorkspaceNotices, workspaceTitle } from './workspace-i18n.js';
import type { FileManagerPresentation, WorkspaceFileManagerApi } from './file-manager-api.js';
import { fileListKey } from './file-list-key.js';
import { workspaceSessionTabsKey, type WorkspaceTabsComponent } from './workspace-session-tabs-key.js';
import WorkspaceTile from './WorkspaceTile.vue';
import WorkspaceLoading from './WorkspaceLoading.vue';
import 'dockview-vue/dist/styles/dockview.css';
import './workspace.css';

export const activate: PluginModuleApi['activate'] = (context) => {
	registerWorkspaceNotices(context);
	attachPluginStylesheet(context, import.meta.url);

	const filePresentations = shallowReactive(new Set<{ presentation: FileManagerPresentation }>());
	const filePresentation = computed(() => [...filePresentations].at(-1));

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
				props: ['context', 'view', 'filesOnly'],

				setup(props: PluginWindowProps & { filesOnly?: boolean }) {
					const { locale } = useI18n({ useScope: 'global' });
					const i18n = new WorkspaceI18n(locale);
					onScopeDispose(i18n.dispose);
					provide(
						workspaceSessionTabsKey,
						props.filesOnly
							? { component: sessionTabs, preload: preloadTabs }
							: { component: terminalTabs, preload: preloadTerminalTabs },
					);
					provide(workspaceLayoutStateKey, layouts);
					provide(
						fileListKey,
						computed(() => filePresentation.value?.presentation.list),
					);
					return () =>
						h(App, { ...props, ctx: context, i18n, openFile: filePresentation.value?.presentation.open });
				},
			});
		},

		loadingComponent: WorkspaceLoading,
		delay: 0,
	});

	const FileManagerView = defineComponent({
		props: ['context', 'view'],

		setup(props: PluginWindowProps) {
			return () => h(WorkspaceView, { ...props, filesOnly: true });
		},
	});

	context.provide('fileManager', {
		registerFilePresentation(presentation) {
			const registration = { presentation };
			filePresentations.add(registration);
			return {
				view: FileManagerView,

				unregister() {
					filePresentations.delete(registration);
				},
			};
		},
	} satisfies WorkspaceFileManagerApi);

	context.contribute({
		applications: [
			{
				id: 'main',
				label: workspaceTitle,
				component: WorkspaceView,
				scrollMode: 'content',
				tile: { component: WorkspaceTile, showAtIconSize: true },
				icon: SquareTerminal,
				preload,
				defaultWindowSize: { width: 1080, height: 700 },
			},
		],
	});
	context.self.readiness.set({ state: 'ready' });
};
