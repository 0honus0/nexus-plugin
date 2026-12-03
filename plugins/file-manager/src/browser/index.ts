import { attachPluginStylesheet } from '../../../../shared/browser/plugin-stylesheet.mjs';
import type { FileManagerFile, FileManagerOpenFile } from '@nexus-terminal/workspace/file-manager-api';
import { FolderOpen } from '@lucide/vue';
import { defineComponent, h, onScopeDispose, reactive, shallowRef, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import type { PluginModuleApi, PluginWindowApi, PluginWindowProps } from 'nexus-terminal/browser';
import { UiLoadingTiles } from 'nexus-terminal/browser/ui';
import FilePreviewWindow from './FilePreviewWindow.vue';
import FileManagerTile from './FileManagerTile.vue';
import FileList from '../../../../shared/browser/FileList.vue';
import { language, messages } from './messages.js';
import { previewFormat } from './preview-formats.js';
import { PreviewDocument } from './preview-document.js';
import { EditorPreferences } from './editor-preferences.js';

export const activate: PluginModuleApi['activate'] = (context) => {
	attachPluginStylesheet(context, import.meta.url);
	context.app.log.registerMessages({ en: messages.en.notices, zh: messages.zh.notices });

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

	const fileManagerView = shallowRef<Component>();
	context.use({ workspace: ['@nexus-terminal/workspace', 'fileManager'] }, ({ plugin, signal, onDispose }) => {
		const presentation = { list: FileList, open: openFile };
		const { view: component, unregister } = plugin.workspace.registerFilePresentation(presentation);

		function release() {
			unregister();
			if (fileManagerView.value === component) fileManagerView.value = undefined;
		}

		signal.addEventListener('abort', release, { once: true });
		onDispose(() => {
			signal.removeEventListener('abort', release);
			release();
		});
		fileManagerView.value = component;
	});

	const component = defineComponent({
		props: ['context', 'view'],

		setup(props: PluginWindowProps) {
			const { view } = props;
			const batch = pending.shift();
			if (!batch) {
				const { locale } = useI18n({ useScope: 'global' });
				return () =>
					fileManagerView.value
						? h(fileManagerView.value, props)
						: h(UiLoadingTiles, {
								role: 'status',
								'aria-label': messages[language(locale.value)].loading,
								style: { minBlockSize: '100%', alignContent: 'center' },
							});
			}

			const tabs = shallowRef(batch.documents);
			const active = shallowRef(tabs.value.at(-1)?.id);

			function add(document: PreviewDocument) {
				if (!tabs.value.some((tab) => tab.id === document.id)) tabs.value = [...tabs.value, document];
				active.value = document.id;
			}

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
				h(FilePreviewWindow, {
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
				});
		},
	});

	context.contribute({
		applications: [
			{
				id: 'main',

				label: (locale) => messages[language(locale)].title,

				icon: FolderOpen,
				component,
				tile: { component: FileManagerTile, showAtIconSize: true },
				multipleWindows: true,
				scrollMode: 'content',
				defaultWindowSize: { width: 920, height: 600 },
			},
		],
	});
	context.self.readiness.set({ state: 'ready' });
};
