import { fileManagerServicesKey, type FileManagerServices } from './file-manager-services.js';

import type { FileManagerFile, FileManagerOpenFile } from './file-document-types.js';
import type { FileManagerApi } from './file-manager-api.js';
import type { ConnectionsClientApi } from '@nexus-terminal/connections/connections-client-api';
import type { CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
import { FolderOpen } from '@lucide/vue';
import { defineComponent, h, nextTick, onScopeDispose, provide, reactive, shallowRef, watch } from 'vue';

import type { PluginModuleApi, PluginScopeApi, PluginWindowApi, PluginWindowProps } from 'nexus-terminal/browser';
import FileManagerApp from './FileManagerApp.vue';
import FilePreviewWindow from './FilePreviewWindow.vue';
import { fileManagerTitle } from './messages.js';
import { previewFormat } from './preview-formats.js';
import { PreviewDocument } from './preview-document.js';
import { EditorPreferences } from './editor-preferences.js';
import { FileManagerWindow } from './file-manager-window.js';
import { FileManagerResume } from './file-manager-resume.js';
import { FilePreferences, filePreferencesKey } from './file-preferences.js';
import { useFileManagerI18n, registerFileNotices } from './file-manager-i18n.js';

export const activate: PluginModuleApi['activate'] = (context) => {
	registerFileNotices(context);

	const editorPreferences = new EditorPreferences();
	const pending: { group: string | undefined; documents: PreviewDocument[] }[] = [];
	const previews = new Map<PluginWindowApi, { group: string | undefined; add(document: PreviewDocument): void }>();

	const openFile: FileManagerOpenFile = (file) => {
		const document = reactive(new PreviewDocument(file, previewFormat(file.name)));
		const group = editorPreferences.value.value.tabScope === 'session' ? file.sessionId : undefined;
		if (file.mode === 'reuse') {
			const targets = [...previews].filter(([view, preview]) => !view.signal.aborted && preview.group === group);
			const target = targets.find(([view]) => view.state.value.focused) ?? targets.at(-1);
			if (target) {
				const [view, preview] = target;
				preview.add(document);
				view.focus();
				return true;
			}
			const opening = pending.findLast((batch) => batch.group === group);
			if (opening) {
				if (!opening.documents.some((tab) => tab.id === document.id)) opening.documents.push(document);
				return true;
			}
		}
		const batch = { group, documents: [document] };
		pending.push(batch);
		try {
			context.app.windows.open('main');
		} catch (cause) {
			const index = pending.indexOf(batch);
			if (index !== -1) pending.splice(index, 1);
			throw cause;
		}
		return true;
	};

	const preferences = new FilePreferences(context);
	const resume = new FileManagerResume(context);
	const services = shallowRef<FileManagerServices>();
	const connections = shallowRef<ConnectionsClientApi>();
	const credentials = shallowRef<CredentialsClientApi>();
	context.use(
		{
			connections: ['@nexus-terminal/connections', 'connections'],
			credentials: ['@nexus-terminal/credentials', 'credentials'],
		},
		({ plugin, signal }) => {
			signal.throwIfAborted();
			signal.addEventListener(
				'abort',
				() => {
					connections.value = undefined;
					credentials.value = undefined;
				},
				{ once: true },
			);
			connections.value = plugin.connections;
			credentials.value = plugin.credentials;
		},
	);
	const api = {
		bindWindow(view: PluginWindowApi, owner: PluginScopeApi) {
			const window = new FileManagerWindow(
				context,
				view,
				owner.signal,
				preferences,
				openFile,
				connections,
				resume,
				services,
			);
			const removePluginCleanup = context.onDispose(dispose);
			const removeViewCleanup = view.onDispose(dispose);
			const removeOwnerCleanup = owner === view ? undefined : owner.onDispose(dispose);

			function dispose(): Promise<void> {
				removePluginCleanup();
				removeViewCleanup();
				removeOwnerCleanup?.();
				return window.dispose();
			}

			return window;
		},
	} satisfies FileManagerApi;

	const component = defineComponent({
		props: ['context', 'view'],

		setup(props: PluginWindowProps) {
			provide(fileManagerServicesKey, services);
			const { view } = props;
			const batch = pending.shift();
			if (!batch) {
				const i18n = useFileManagerI18n();
				const files = api.bindWindow(view, view);
				provide(filePreferencesKey, preferences);

				return () =>
					services.value
						? h(FileManagerApp, {
								context,
								view,
								i18n,
								connections: connections.value,
								credentials: credentials.value,
								files,
							})
						: null;
			}

			const tabs = shallowRef(batch.documents);
			const active = shallowRef(tabs.value.at(-1)?.id);

			function add(document: PreviewDocument) {
				if (!tabs.value.some((tab) => tab.id === document.id)) tabs.value = [...tabs.value, document];
				active.value = document.id;
			}

			watch(
				tabs,
				(documents, _, onCleanup) => {
					for (const tab of documents) onCleanup(tab.file.source.track(tab, view, active));
				},
				{ immediate: true, flush: 'sync' },
			);

			previews.set(view, { group: batch.group, add });
			onScopeDispose(() => {
				previews.delete(view);
			});

			function close(ids: readonly string[]) {
				const closed = new Set(ids);
				const remaining = tabs.value.filter((tab) => !closed.has(tab.id));
				if (active.value && closed.has(active.value)) {
					const index = tabs.value.findIndex((tab) => tab.id === active.value);
					active.value =
						tabs.value.slice(index + 1).find((tab) => !closed.has(tab.id))?.id ?? remaining.at(-1)?.id;
				}
				tabs.value = remaining;
			}

			return () =>
				services.value
					? h(FilePreviewWindow, {
							tabs: tabs.value,
							view,
							log: context.app.log,
							active: active.value,
							editorPreferences,

							'onUpdate:active': (id) => {
								active.value = id;
							},

							onClose: close,

							onOpen: (file: FileManagerFile) => {
								add(reactive(new PreviewDocument(file, previewFormat(file.name))));
							},
						})
					: null;
		},
	});

	context.contribute({
		applications: [
			{
				id: 'main',

				label: fileManagerTitle,

				icon: FolderOpen,
				component,
				multipleWindows: true,
				scrollMode: 'content',
				defaultWindowSize: { width: 920, height: 600 },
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
		scope.provide('files', api);
		context.self.readiness.set({ state: 'ready' });
	});
};
