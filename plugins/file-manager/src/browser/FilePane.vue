<script setup lang="ts">
	import { computed, onBeforeUnmount, onScopeDispose, ref, shallowRef, watch, nextTick, useTemplateRef } from 'vue';
	import type { Ref } from 'vue';
	import { useDropZone, useClipboard, useMediaQuery, useStorage } from '@vueuse/core';
	import {
		Search,
		Copy,
		Scissors,
		ClipboardPaste,
		FilePlus,
		Folder,
		Eye,
		EyeOff,
		ListFilter,
		ListChecks,
		ChevronDown,
		ChevronUp,
		RefreshCw,
		Upload,
		FolderUp,
		Download,
		FolderPlus,
		Pencil,
		Trash2,
		X,
		FolderSync,
		Terminal,
		Archive,
		Send,
		Shield,
	} from '@lucide/vue';
	import { UiButton, UiInput, UiDropdownMenu } from 'nexus-terminal/browser/ui';
	import type { UiMenuItem } from 'nexus-terminal/browser/ui';
	import type { FileManagerI18n } from './file-manager-i18n.js';
	import type { FileManagerListEmits, FileManagerListNavigation, FileManagerListProps } from './file-list-types.js';
	import type { FileManagerWindow } from './file-manager-window.js';
	import { directoryCacheLimit } from './files/directory-cache';
	import { fileMenuContext, fileMenuTargets, type FileMenuContext } from './files/file-menu';
	import { useFileOrder } from './files/use-file-order';
	import type { FileSort, FileSortField } from './files/file-order';
	import FileList from './files/FileList.vue';
	import type { FileEntry } from '../shared/workspace-file-types';
	import { useFileSearch } from './files/use-file-search';
	import {
		droppedEntries,
		readDroppedTree,
		readPickedTree,
		treeFromDirectoryInput,
		type DirectoryPicker,
	} from './files/transfer-tree';
	import { useRemoteFileDrag } from './files/use-remote-file-drag';
	import FileIcon from './files/FileIcon.vue';
	import { useFileScale } from './files/file-scale.js';
	import type { FileTerminalDirectoryApi } from './file-manager-api.js';
	import PathFavorites from './files/PathFavorites.vue';
	import WorkspacePathBar from './files/WorkspacePathBar.vue';
	import FileOperationDialogs from './files/FileOperationDialogs.vue';
	import { useFilePreferences } from './file-preferences.js';
	import { useFileOperations } from './files/use-file-operations';
	import { useWorkspaceFilesState } from './files/workspace-files-state';
	import { WorkspaceClient } from './workspace-client';
	import { useFiles } from './use-files';
	import { usePinchZoom } from '../../../../shared/browser/composables/use-pinch-zoom.mjs';
	const props = defineProps<{
		ownerId: string;
		sessionId: string;
		sessionSignal: AbortSignal;
		directory: Ref<string>;
		enabled: boolean;
		connected: boolean;
		manager: FileManagerWindow;
		i18n: FileManagerI18n;
		terminalDirectory?: FileTerminalDirectoryApi;
		scale?: number;
		filesOnly?: boolean;
	}>();
	const emit = defineEmits<{ scale: [value: number] }>();
	const { t } = props.i18n;
	const listNavigation = useTemplateRef<FileManagerListNavigation>('fileList');
	const lifetime = new AbortController();
	const signal = AbortSignal.any([props.sessionSignal, lifetime.signal]);
	onScopeDispose(() => lifetime.abort());
	onBeforeUnmount(() => props.manager.setPanelBusy(props.ownerId, props.sessionId, false));
	const { context: ctx } = props.manager;
	const client = new WorkspaceClient(ctx, signal),
		shared = useWorkspaceFilesState();
	const files = useFiles(
		ctx,
		props.sessionId,
		signal,
		props.directory,
		() => props.enabled,
		() => props.connected,
		() => props.terminalDirectory?.read(signal),
	);
	const { path, loaded, directoryChanging, showDirectoryLoading, showRefreshLoading, mutating, busy } = files;
	const preferences = useFilePreferences();
	const operations = useFileOperations(
		props.manager,
		props.sessionId,
		signal,
		files,
		() => preferences.confirmDeletion.value,
	);
	const browserSearch = useFileSearch(ctx, props.sessionId, path, signal);
	const { query: search, searching, truncated } = browserSearch;
	const showHidden = useStorage('nexus-terminal:file-manager:show-hidden', true, undefined, {
		writeDefaults: false,
		flush: 'sync',
	});
	const surface = ref<HTMLElement>(),
		searchTrigger = ref<InstanceType<typeof UiButton>>(),
		searchDock = ref<HTMLElement>(),
		searchExpanded = ref(false),
		sort = ref<FileSort>({ field: 'name', direction: 'asc' });
	const {
		scale: fileScale,
		style: fileScaleStyle,
		inputScale,
	} = useFileScale(
		surface,
		() => props.scale,
		(value) => emit('scale', value),
	);
	usePinchZoom(surface, inputScale.beginPinch, inputScale.pinch);
	const textClipboard = useClipboard({ legacy: true });
	const selected = shallowRef<string[]>([]),
		anchor = ref(''),
		context = shallowRef<FileMenuContext>();
	const syncing = ref<'toTerminal' | 'fromTerminal'>();
	const touchAvailable = useMediaQuery('(any-pointer: coarse)');
	const mouseAvailable = useMediaQuery('(any-pointer: fine)');
	const multiSelect = ref(false);

	const uploadInput = ref<HTMLInputElement>();
	const directoryInput = ref<HTMLInputElement>();
	const directoryReady = computed(() => props.enabled && loaded.value && !directoryChanging.value);
	const canWriteDirectory = computed(() => directoryReady.value && !busy.value);
	const directoryScroll = new Map<string, number>();
	const pendingScroll = ref<number>();
	let touchClick = false;
	let opening: AbortController | undefined;

	function uploadSelected(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const chosen = Array.from(input.files ?? []);
		input.value = '';
		if (canWriteDirectory.value && chosen.length) files.upload(chosen);
	}

	function uploadDirectoryInput(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const chosen = Array.from(input.files ?? []);
		input.value = '';
		if (!canWriteDirectory.value || !chosen.length) return;
		try {
			void files.uploadTree(treeFromDirectoryInput(chosen), path.value);
		} catch (cause) {
			client.report(cause);
		}
	}

	async function chooseUploadDirectory() {
		if (!canWriteDirectory.value) return;
		const pick = (window as Window & { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;
		if (!pick) {
			directoryInput.value?.click();
			return;
		}
		const directory = path.value;
		try {
			const root = await pick.call(window);
			const entries = await readPickedTree(root, signal);
			if (!signal.aborted) void files.uploadTree(entries, directory);
		} catch (cause) {
			client.report(cause);
		}
	}

	function displayName(entry: FileEntry) {
		return 'relativePath' in entry ? String(entry.relativePath) : entry.name;
	}

	const parentPath = computed(() => path.value.replace(/\/[^/]+\/?$/, '') || '/');
	const parent = computed<FileEntry | undefined>(() =>
		loaded.value && path.value !== '/'
			? { name: '..', path: parentPath.value, kind: 'directory', size: 0, modifiedAt: 0, mode: 0 }
			: undefined,
	);
	const modifiedDate = computed(
		() => new Intl.DateTimeFormat(props.i18n.language.value, { dateStyle: 'short', timeStyle: 'short' }),
	);
	const source = computed(() =>
		browserSearch.active.value ? (browserSearch.entries.value ?? []) : files.entries.value,
	);
	const { ordered, sorting, showSortLoading } = useFileOrder(
		source,
		sort,
		computed(() => (browserSearch.active.value ? undefined : path.value)),
	);
	const sortFields = [
		{ id: 'name', label: 'sortName' },
		{ id: 'type', label: 'fileType' },
		{ id: 'size', label: 'fileSize' },
		{ id: 'modified', label: 'fileModified' },
	] as const;
	const sortItems = computed<UiMenuItem[]>(() =>
		sortFields.map(({ id, label }) => ({
			id,
			label: t(label),
			icon: sort.value.field === id ? (sort.value.direction === 'asc' ? ChevronUp : ChevronDown) : undefined,
		})),
	);
	const rows = computed(() =>
		showHidden.value
			? ordered.value
			: ordered.value.filter((entry) => {
					const name = displayName(entry);
					return !name.startsWith('.') && !name.includes('/.');
				}),
	);
	const visibleRows = computed(() => (parent.value ? [parent.value, ...rows.value] : rows.value));
	const rowIndexByPath = computed(() => {
		const indices = new Map<string, number>();
		visibleRows.value.forEach((entry, index) => indices.set(entry.path, index));
		return indices;
	});
	const selectedPaths = computed(() => new Set(selected.value));
	const cutPaths = computed(() => {
		const clipboard = shared.clipboard.value;
		return new Set(
			clipboard?.operation === 'cut' && clipboard.sourceSessionId === props.sessionId ? clipboard.paths : [],
		);
	});
	const selectedEntries = computed(() => {
		if (!selected.value.length) return [];
		if (selected.value.length > rows.value.length / 2)
			return rows.value.filter((entry) => selectedPaths.value.has(entry.path));
		const indices = rowIndexByPath.value;
		const positions: number[] = [];
		for (const key of selected.value) {
			const index = indices.get(key);
			if (index !== undefined && !isParent(visibleRows.value[index])) positions.push(index);
		}
		return positions.sort((a, b) => a - b).map((index) => visibleRows.value[index]);
	});
	const dragEnabled = computed(
		() =>
			mouseAvailable.value &&
			props.enabled &&
			loaded.value &&
			!directoryChanging.value &&
			!busy.value &&
			!multiSelect.value,
	);
	const drag = useRemoteFileDrag(
		() => dragEnabled.value,
		() => listNavigation.value?.viewport,

		(remote) => visibleRows.value[rowIndexByPath.value.get(remote) ?? -1],

		(entry) => (selectedPaths.value.has(entry.path) ? selectedEntries.value : [entry]),
		operations.move,
	);

	const isParent = (entry?: FileEntry) => entry?.name === '..';

	function prefetchEntry(entry: FileEntry, event?: PointerEvent) {
		if (event?.pointerType !== 'touch' && entry.kind === 'directory') files.prefetch(entry.path);
	}

	watch([path, browserSearch.active], ([directory, searching], [previous, wasSearching]) => {
		opening?.abort();
		drag.clear();
		if (directory !== previous) {
			selected.value = [];
			anchor.value = '';
			context.value = undefined;
		}
		const list = listNavigation.value?.viewport;
		if (list && !wasSearching) {
			directoryScroll.delete(previous);
			if (list.scrollTop) {
				directoryScroll.set(previous, list.scrollTop);
				const oldest = directoryScroll.keys().next();
				if (directoryScroll.size > directoryCacheLimit && !oldest.done) directoryScroll.delete(oldest.value);
			}
		}
		if (list?.contains(list.ownerDocument.activeElement)) list.focus({ preventScroll: true });
		pendingScroll.value = searching ? 0 : (directoryScroll.get(directory) ?? 0);
	});
	watch(sorting, (active) => {
		if (active && !ordered.value.length && pendingScroll.value === undefined)
			pendingScroll.value = listNavigation.value?.viewport?.scrollTop;
	});
	watch(
		[pendingScroll, sorting],
		([offset, active]) => {
			if (offset === undefined || active) return;
			pendingScroll.value = undefined;
			listNavigation.value?.scrollToOffset(offset);
		},
		{ flush: 'post' },
	);
	watch(files.entries, () => {
		if (browserSearch.active.value) void browserSearch.refresh();
	});
	watch(
		() => busy.value || !!syncing.value,
		(value) => props.manager.setPanelBusy(props.ownerId, props.sessionId, value),
		{ immediate: true, flush: 'sync' },
	);
	watch([visibleRows, sorting], () => {
		if (sorting.value || (!selected.value.length && !anchor.value)) return;
		const indices = rowIndexByPath.value;
		selected.value = selected.value.filter((p) => indices.has(p));
		if (!indices.has(anchor.value)) anchor.value = '';
	});

	function up() {
		void files.load(parentPath.value);
	}

	function changeSort(key: string) {
		const field: FileSortField | undefined = sortFields.find((item) => item.id === key)?.id;
		if (!field) return;
		sort.value = {
			field,
			direction: sort.value.field === field && sort.value.direction === 'asc' ? 'desc' : 'asc',
		};
	}

	function toggleSelection(entry: FileEntry) {
		selected.value = selectedPaths.value.has(entry.path)
			? selected.value.filter((item) => item !== entry.path)
			: [...selected.value, entry.path];
		anchor.value = entry.path;
	}

	function toggleMultiSelect() {
		multiSelect.value = !multiSelect.value;
		selected.value = [];
		anchor.value = '';
	}

	function select(entry: FileEntry, event?: MouseEvent) {
		touchClick = event instanceof PointerEvent && ['touch', 'pen'].includes(event.pointerType);
		opening?.abort();
		if (multiSelect.value && !isParent(entry)) {
			toggleSelection(entry);
		} else if (event?.shiftKey) {
			selectRange(entry);
		} else if (event?.ctrlKey || event?.metaKey) {
			toggleSelection(entry);
		} else {
			selected.value = [entry.path];
			anchor.value = entry.path;
			if (touchClick || (event && entry.kind === 'directory')) void openEntry(entry);
		}
	}

	function selectRange(entry: FileEntry) {
		const indices = rowIndexByPath.value;
		const start = indices.get(anchor.value);
		const end = indices.get(entry.path);
		if (start !== undefined && end !== undefined) {
			selected.value = visibleRows.value
				.slice(Math.min(start, end), Math.max(start, end) + 1)
				.map((row) => row.path);
		} else {
			selected.value = [entry.path];
			anchor.value = entry.path;
		}
	}

	function doubleClick(entry: FileEntry, event: MouseEvent) {
		if (touchClick || multiSelect.value || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
		if (entry.kind !== 'directory') void openEntry(entry);
	}

	const menuTargets = computed(() => fileMenuTargets(context.value, selectedEntries.value));

	function setContext(entry?: FileEntry) {
		context.value = fileMenuContext(entry, multiSelect.value, selectedEntries.value);
	}

	function prepareContext(entry?: FileEntry) {
		setContext(entry);
		if (entry && context.value !== 'selection' && !isParent(entry)) {
			selected.value = [entry.path];
			anchor.value = entry.path;
			context.value = 'selection';
		}
	}

	async function openEntry(entry: FileEntry, mode: 'reuse' | 'new' = 'reuse') {
		opening?.abort();
		if (!props.enabled || !loaded.value || directoryChanging.value || signal.aborted) return;
		try {
			if (entry.kind === 'link') {
				const request = new AbortController();
				opening = request;
				const active = AbortSignal.any([signal, request.signal]);
				entry = await client.resolveFile(props.sessionId, entry.path, active);
				if (active.aborted || !props.enabled || directoryChanging.value) return;
			}
			if (entry.kind === 'directory') await files.load(entry.path);
			else if (entry.kind === 'file') await activateFile(entry, mode);
		} catch (cause) {
			client.report(cause);
		}
	}

	async function activateFile(entry: FileEntry, mode: 'reuse' | 'new' = 'reuse') {
		if (entry.kind !== 'file' || !props.enabled || !loaded.value || directoryChanging.value || signal.aborted)
			return;
		try {
			props.manager.openFile(props.ownerId, props.sessionId, entry, mode);
		} catch (cause) {
			client.report(cause);
		}
	}

	const archiveFormat = (name: string) =>
		/\.zip$/i.test(name)
			? 'zip'
			: /\.(?:tar\.gz|tgz)$/i.test(name)
				? 'tar.gz'
				: /\.(?:tar\.bz2|tbz2?)$/i.test(name)
					? 'tar.bz2'
					: undefined;

	const menuItems = computed<UiMenuItem[]>(() => {
		const { entry, entries } = menuTargets.value;
		const first = entries[0];
		const single = entries.length === 1;
		const noTargets = !entries.length;
		return [
			...(entry?.kind === 'directory' ? [{ id: 'open', label: t('openDirectory'), icon: Folder }] : []),
			...(entry?.kind === 'link' ? [{ id: 'open', label: t('openLink'), icon: Eye }] : []),
			...(single && first.kind === 'file'
				? [
						{ id: 'openFile', label: t('openFile'), icon: Eye },
						{ id: 'openFileNew', label: t('openFileNew'), icon: Eye },
					]
				: []),
			...(touchAvailable.value && entry && !isParent(entry) && !multiSelect.value
				? [{ id: 'select', label: t('selectFiles'), icon: ListChecks }]
				: []),
			{ id: 'file', label: t('file'), icon: FilePlus },
			{ id: 'mkdir', label: t('mkdir'), icon: FolderPlus },
			{ id: 'copy', label: t('filesMenu.copy'), icon: Copy, disabled: noTargets, separatorBefore: true },
			{ id: 'cut', label: t('filesMenu.cut'), icon: Scissors, disabled: noTargets },
			{
				id: 'paste',
				label: t('filesMenu.paste'),
				icon: ClipboardPaste,
				disabled: !shared.clipboard.value,
			},
			{ id: 'send', label: t('filesMenu.send'), icon: Send, disabled: noTargets },
			{
				id: 'compress',
				label: t('filesMenu.compress'),
				icon: Archive,
				disabled: noTargets,
				separatorBefore: true,
			},
			...(single && archiveFormat(first.name)
				? [{ id: 'extract', label: t('filesMenu.extract'), icon: Archive }]
				: []),
			{ id: 'permissions', label: t('filesMenu.permissions'), icon: Shield, disabled: noTargets },
			{ id: 'rename', label: t('rename'), icon: Pencil, disabled: !single },
			{
				id: 'download',
				label: t(!noTargets && (!single || first.kind === 'directory') ? 'downloadArchive' : 'download'),
				icon: Download,
				disabled:
					noTargets || entries.some((entry) => entry.kind === 'other' || (!single && entry.kind === 'link')),
			},
			{
				id: 'remove',
				label: t('remove'),
				icon: Trash2,
				disabled: noTargets,
				tone: 'danger',
				separatorBefore: true,
			},
			{
				id: 'copyPath',
				label: t('copyPath'),
				icon: Copy,
				separatorBefore: true,
				disabled: context.value === 'selection' && !entry,
			},
		];
	});

	async function menuAction(id: string) {
		if (
			!props.enabled ||
			!loaded.value ||
			directoryChanging.value ||
			busy.value ||
			!menuItems.value.some((item) => item.id === id && !item.disabled)
		)
			return;
		const { entry, entries } = menuTargets.value;
		const directory = entry?.kind === 'directory' ? entry.path : path.value;
		if (id === 'select' && entry) {
			if (!multiSelect.value) toggleMultiSelect();
			toggleSelection(entry);
		} else if (id === 'open' && entry) await openEntry(entry);
		else if ((id === 'openFile' || id === 'openFileNew') && entries[0])
			await activateFile(entries[0], id === 'openFileNew' ? 'new' : 'reuse');
		else if (id === 'copy' || id === 'cut') operations.copy(entries, id);
		else if (id === 'paste') await operations.paste(path.value);
		else if (id === 'download') await files.downloadSelection(entries);
		else if (id === 'copyPath') {
			try {
				await textClipboard.copy(entry?.path ?? path.value);
			} catch (cause) {
				client.report(cause);
			}
		} else if (id === 'file' || id === 'mkdir') operations.open(id, [], directory);
		else if (id === 'compress') operations.open('compress', entries, path.value);
		else if (id === 'extract' && entries[0])
			operations.open('extract', entries, path.value, archiveFormat(entries[0].name));
		else if (id === 'rename' || id === 'remove' || id === 'permissions' || id === 'send')
			operations.open(id, entries, path.value);
	}

	async function synchronize(direction: 'toTerminal' | 'fromTerminal', directory = path.value) {
		if (!props.terminalDirectory || syncing.value || !props.enabled || !props.connected || signal.aborted) return;
		syncing.value = direction;
		try {
			if (direction === 'fromTerminal') await files.followTerminal();
			else await props.terminalDirectory.change(directory, signal);
			return true;
		} catch (cause) {
			client.report(cause);
		} finally {
			syncing.value = undefined;
		}
	}

	function shortcut(event: KeyboardEvent) {
		if (
			!props.enabled ||
			!loaded.value ||
			directoryChanging.value ||
			busy.value ||
			operations.state.kind ||
			operations.state.overwrite ||
			event.defaultPrevented ||
			event.isComposing
		)
			return;
		const target = event.target as HTMLElement;
		if (target.closest('input,textarea,[contenteditable="true"],[role="menu"]')) return;
		let action: (() => void) | undefined;
		const key = event.key.toLowerCase(),
			mod = event.ctrlKey || event.metaKey;
		const selectedIndex = rowIndexByPath.value.get(selected.value.at(-1) ?? '') ?? -1;
		const entry = visibleRows.value[selectedIndex];
		if (mod && key === 'f' && props.enabled && loaded.value) action = showSearch;
		else if (mod && key === 'c') action = () => operations.copy(selectedEntries.value, 'copy');
		else if (mod && key === 'x') action = () => operations.copy(selectedEntries.value, 'cut');
		else if (mod && key === 'v')
			action = () => {
				void operations.paste(path.value);
			};
		else if (mod && key === 'a')
			action = () => {
				selected.value = rows.value.map((e) => e.path);
			};
		else if ((event.altKey && key === 'arrowup') || key === 'backspace') action = up;
		else if (key === 'f5')
			action = () => {
				void files.load();
			};
		else if (key === 'f2' && selectedEntries.value.length === 1)
			action = () => operations.open('rename', selectedEntries.value);
		else if (key === 'delete' && selectedEntries.value.length)
			action = () => operations.open('remove', selectedEntries.value);
		else if (mod && event.shiftKey && key === 'n') action = () => operations.open('mkdir', []);
		else if (key === 'enter' && entry && listNavigation.value?.viewport?.contains(target))
			action = () => openFromKeyboard(entry);
		else if (key === 'arrowdown' || key === 'arrowup' || key === 'home' || key === 'end')
			action = () => moveFileFocus(target, selectedIndex, key, event.shiftKey);
		if (action) {
			event.preventDefault();
			event.stopPropagation();
			action();
		}
	}

	function moveFileFocus(target: HTMLElement, selectedIndex: number, key: string, extend: boolean) {
		const focusedPath = target.closest<HTMLElement>('[data-file-path]')?.dataset.filePath;
		const entries = visibleRows.value;
		if (!entries.length) return;
		const index = focusedPath !== undefined ? (rowIndexByPath.value.get(focusedPath) ?? -1) : selectedIndex;
		const nextIndex =
			key === 'home'
				? 0
				: key === 'end'
					? entries.length - 1
					: key === 'arrowdown'
						? (index + 1) % entries.length
						: index > 0
							? index - 1
							: entries.length - 1;
		const next = entries[nextIndex];
		if (!next) return;
		if (extend) {
			if (!anchor.value) anchor.value = entries[index]?.path ?? next.path;
			selectRange(next);
		} else {
			selected.value = [next.path];
			anchor.value = next.path;
		}
		prefetchEntry(next);
		void listNavigation.value?.focusEntry(nextIndex);
	}

	async function showSearch() {
		searchExpanded.value = true;
		await nextTick();
		surface.value?.querySelector<HTMLInputElement>('.workspace-file-search input')?.focus();
	}

	function closeSearch() {
		search.value = '';
		searchExpanded.value = false;
		void nextTick(() => searchTrigger.value?.$el.focus({ preventScroll: true }));
	}

	function clearSearch() {
		if (search.value) {
			search.value = '';
			void showSearch();
		} else closeSearch();
	}

	function submitSearch(event: KeyboardEvent) {
		if (event.isComposing) return;
		event.preventDefault();
		void browserSearch.search();
	}

	const { isOverDropZone } = useDropZone(surface, {
		checkValidity: (items) => Array.from(items).some((item) => item.kind === 'file'),

		async onDrop(dropped, event) {
			if (!canWriteDirectory.value) return;
			const items = event.dataTransfer?.items;
			const roots = items ? droppedEntries(items) : [];
			if (!roots.some((entry) => !(entry instanceof File) && entry.isDirectory)) {
				if (dropped?.length) files.upload(dropped);
				return;
			}
			const directory = path.value;
			try {
				const entries = await readDroppedTree(roots, signal);
				if (!signal.aborted) void files.uploadTree(entries, directory);
			} catch (cause) {
				client.report(cause);
			}
		},
	});

	function activateWithKeyboard(entry: FileEntry, event: KeyboardEvent) {
		if (event.isComposing || !loaded.value || directoryChanging.value || busy.value) return;
		event.preventDefault();
		openFromKeyboard(entry);
	}

	function openFromKeyboard(entry: FileEntry) {
		void openEntry(entry);
	}

	function size(bytes: number) {
		const unit = bytes < 1024 ? 'B' : bytes < 1024 ** 2 ? 'KiB' : bytes < 1024 ** 3 ? 'MiB' : 'GiB';
		const divisor = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 }[unit];
		return props.i18n.n(Math.round((bytes / divisor) * 10) / 10) + ' ' + unit;
	}

	const listProps = computed<FileManagerListProps>(() => ({
		entries: visibleRows.value,
		selectedPaths: selectedPaths.value,
		cutPaths: cutPaths.value,
		filesOnly: props.filesOnly,
		enabled: props.enabled,
		busy: showDirectoryLoading.value || searching.value || showSortLoading.value,
		menuDisabled: !props.enabled || !loaded.value || directoryChanging.value || mutating.value,
		menuItems: menuItems.value,
		emptyTitle:
			loaded.value &&
			browserSearch.active.value &&
			browserSearch.entries.value !== undefined &&
			!rows.value.length
				? t('noFilesMatch')
				: undefined,
		fileScaleStyle: fileScaleStyle.value,
		locale: props.i18n.language.value,
		scale: fileScale.value,
		sort: sort.value,
		draggable: dragEnabled.value,
		dropPath: drag.dropPath.value,
		t,
		isParent,
		displayName,
		size,

		modifiedDate: (time) => modifiedDate.value.format(time),
	}));

	const listListeners = {
		menu: menuAction,

		select,
		open: doubleClick,
		enter: activateWithKeyboard,

		context: setContext,

		prepare: prepareContext,
		prefetch: prefetchEntry,
		cancelPrefetch: files.cancelScheduledPrefetch,
		sort: changeSort,
	} satisfies { [Event in keyof FileManagerListEmits]: (...args: FileManagerListEmits[Event]) => unknown };
</script>
<template>
	<section
		ref="surface"
		class="workspace-files"
		:data-files-only="filesOnly || undefined"
		:style="{ '--workspace-file-scale': fileScale }"
		:aria-label="t('files')"
		tabindex="0"
		@keydown="shortcut"
		@dragstart="drag.start"
		@dragenter.capture="drag.over"
		@dragover.capture="drag.over"
		@dragleave.capture="drag.leave"
		@drop.capture="drag.drop"
	>
		<input ref="uploadInput" type="file" multiple hidden @change="uploadSelected" />
		<input ref="directoryInput" type="file" webkitdirectory hidden @change="uploadDirectoryInput" />
		<div class="workspace-file-header">
			<div
				class="workspace-file-tools"
				:data-submitting-move="(directoryReady && operations.submittingMove.value) || undefined"
			>
				<UiButton
					class="workspace-file-write"
					appearance="ghost"
					icon-only
					:aria-label="t('upload')"
					:title="t('upload')"
					:disabled="!canWriteDirectory"
					@click="uploadInput?.click()"
					><Upload :size="16" aria-hidden="true"
				/></UiButton>
				<UiButton
					class="workspace-file-write"
					appearance="ghost"
					icon-only
					:disabled="!canWriteDirectory"
					:aria-label="t('uploadDirectory')"
					:title="t('uploadDirectory')"
					@click="chooseUploadDirectory"
					><FolderUp :size="16"
				/></UiButton>
				<UiButton
					appearance="ghost"
					icon-only
					:aria-label="t('refreshFiles')"
					:title="t('refreshFiles')"
					:loading="showRefreshLoading || showSortLoading"
					loading-animation="spinner"
					:disabled="!enabled"
					@click="files.load()"
					><RefreshCw :size="16"
				/></UiButton>
				<Teleport v-if="!searchExpanded && (!filesOnly || searchDock)" :to="searchDock" :disabled="!filesOnly">
					<UiButton
						ref="searchTrigger"
						class="workspace-file-search-trigger"
						appearance="ghost"
						icon-only
						:aria-label="t('searchFiles')"
						:title="t('searchFiles')"
						:disabled="!enabled || !loaded"
						@click="showSearch"
						><Search :size="16"
					/></UiButton>
				</Teleport>
				<UiDropdownMenu :items="sortItems" @select="changeSort"
					><UiButton appearance="ghost" icon-only :aria-label="t('sortFiles')" :title="t('sortFiles')"
						><ListFilter :size="16" /></UiButton
				></UiDropdownMenu>
				<UiButton
					appearance="ghost"
					icon-only
					:aria-label="t('showHidden')"
					:title="t('showHidden')"
					:aria-pressed="showHidden"
					@click="showHidden = !showHidden"
					><component :is="showHidden ? Eye : EyeOff" :size="16"
				/></UiButton>
				<UiButton
					class="workspace-file-write"
					appearance="ghost"
					icon-only
					:aria-label="t('mkdir')"
					:title="t('mkdir')"
					:disabled="!canWriteDirectory"
					@click="operations.open('mkdir', [])"
					><FolderPlus :size="16"
				/></UiButton>
				<UiButton
					class="workspace-file-write"
					appearance="ghost"
					icon-only
					:aria-label="t('file')"
					:title="t('file')"
					:disabled="!canWriteDirectory"
					@click="operations.open('file', [])"
					><FilePlus :size="16"
				/></UiButton>
				<UiButton
					v-if="touchAvailable"
					appearance="ghost"
					icon-only
					:aria-label="t(multiSelect ? 'finishSelectingFiles' : 'selectFiles')"
					:title="t(multiSelect ? 'finishSelectingFiles' : 'selectFiles')"
					:aria-pressed="multiSelect"
					:tone="multiSelect ? 'primary' : 'neutral'"
					:disabled="!enabled || !loaded"
					@click="toggleMultiSelect"
					><ListChecks :size="16"
				/></UiButton>
				<template v-if="!filesOnly">
					<UiButton
						appearance="ghost"
						icon-only
						:aria-label="t('filesMenu.terminalToFiles')"
						:title="t('filesMenu.terminalToFiles')"
						:loading="syncing === 'toTerminal'"
						loading-animation="spinner"
						:disabled="!enabled || !connected || !loaded || !!syncing"
						@click="synchronize('toTerminal')"
						><Terminal :size="16"
					/></UiButton>
					<UiButton
						appearance="ghost"
						icon-only
						:aria-label="t('filesMenu.filesToTerminal')"
						:title="t('filesMenu.filesToTerminal')"
						:loading="syncing === 'fromTerminal'"
						loading-animation="spinner"
						:disabled="!enabled || !connected || !!syncing"
						@click="synchronize('fromTerminal')"
						><FolderSync :size="16"
					/></UiButton>
				</template>
				<PathFavorites
					:path="path"
					:enabled="enabled && loaded"
					:i18n="i18n"
					:navigate="files.load"
					:terminal="
						!filesOnly && connected ? (directory) => synchronize('toTerminal', directory) : undefined
					"
				/>
			</div>
			<Teleport v-if="searchExpanded && (!filesOnly || searchDock)" :to="searchDock" :disabled="!filesOnly">
				<form
					class="workspace-file-search"
					role="search"
					:aria-label="t('searchFiles')"
					@submit.prevent="browserSearch.search()"
					@keydown.esc.stop.prevent="closeSearch"
				>
					<UiInput
						v-model="search"
						type="search"
						:aria-label="t('searchFiles')"
						:placeholder="t('searchFiles')"
						autocomplete="off"
						@keydown.enter="submitSearch"
					>
						<template #leading>
							<UiButton
								class="workspace-file-search-action workspace-file-search-submit"
								type="submit"
								appearance="ghost"
								icon-only
								:aria-label="t('searchFiles')"
								:title="t('searchFiles')"
								:disabled="!search.trim()"
								:loading="searching"
								><Search :size="15"
							/></UiButton>
						</template>
						<template #trailing>
							<UiButton
								class="workspace-file-search-action"
								appearance="ghost"
								icon-only
								:aria-label="t(search ? 'clearSearch' : 'closeSearch')"
								:title="t(search ? 'clearSearch' : 'closeSearch')"
								@click="clearSearch"
								><X :size="15"
							/></UiButton>
						</template>
					</UiInput>
				</form>
			</Teleport>
			<WorkspacePathBar
				:ctx="ctx"
				:signal="signal"
				:i18n="i18n"
				:path="path"
				:loaded="loaded"
				:enabled="enabled"
				:navigate="files.load"
			/>
		</div>
		<p v-if="browserSearch.active.value && truncated" class="workspace-search-limit">
			{{ t('searchTruncated') }}
		</p>
		<FileList ref="fileList" v-bind="listProps" v-on="listListeners">
			<template #icon="{ entry }"><FileIcon :name="entry.name" :kind="entry.kind" /></template>
		</FileList>
		<footer v-if="filesOnly && loaded" class="workspace-file-status">
			<span v-if="!sorting || rows.length">{{
				t(selectedEntries.length ? 'filesMenu.selected' : 'fileCount', {
					count: selectedEntries.length || rows.length,
				})
			}}</span>
			<div ref="searchDock" class="workspace-file-status-search" :data-expanded="searchExpanded || undefined" />
		</footer>
		<div v-if="isOverDropZone && enabled && loaded && !busy" class="workspace-file-drop" aria-hidden="true">
			<Upload :size="30" /><span>{{ t('dropFiles') }}</span>
		</div>
	</section>
	<FileOperationDialogs :operations="operations" :busy="mutating" :i18n="i18n" :session-id="sessionId" />
</template>
<style scoped>
	.workspace-files {
		position: relative;
		container: file-pane / inline-size;
		overflow: hidden;
		background: var(--ui-surface);
	}
	:where(.workspace-file-header) {
		--workspace-control-height: 32px;
		--workspace-control-radius: 8px;
		--workspace-panel-edge: color-mix(in srgb, var(--ui-border) 85%, transparent);
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		align-items: center;
		gap: 6px;
		box-sizing: border-box;
		padding: 7px 9px;
		border-bottom: 1px solid var(--workspace-panel-edge);
		background: color-mix(in srgb, var(--ui-window-header, var(--ui-surface)) 35%, var(--ui-surface));
	}
	.workspace-file-tools {
		--workspace-file-action-size: var(--ui-control-height-compact, 28px);
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px;
		min-width: 0;
	}
	.workspace-file-tools > :deep(.ui-button) {
		--ui-button-height: var(--workspace-file-action-size);
		--ui-button-radius: calc(var(--workspace-control-radius) - 2px);
		--ui-button-border: light-dark(transparent, var(--workspace-panel-edge));
		--ui-button-hover-border: color-mix(in srgb, var(--ui-primary) 25%, var(--ui-border));
		flex: none;
	}
	.workspace-file-tools > :deep(.ui-button:is([data-state='open'], [aria-pressed='true'])) {
		--ui-button-background: color-mix(in srgb, var(--ui-primary) 14%, var(--ui-surface));
		--ui-button-text: var(--ui-primary);
	}
	.workspace-files:not([data-files-only]) .workspace-file-tools {
		--workspace-file-columns: 5;
		display: grid;
		grid-template-columns: repeat(var(--workspace-file-columns), minmax(0, 1fr));
	}
	.workspace-files:not([data-files-only]) .workspace-file-tools:has(> button:nth-of-type(11)) {
		--workspace-file-columns: 6;
	}
	.workspace-files:not([data-files-only]) .workspace-file-tools > :deep(.ui-button) {
		--ui-button-border: var(--workspace-panel-edge);
		inline-size: 100%;
		min-inline-size: 0;
	}
	.workspace-file-tools[data-submitting-move] :deep(.workspace-file-write:disabled) {
		--ui-button-disabled-background: var(--ui-button-background, transparent);
		--ui-button-disabled-border: var(--ui-button-border, transparent);
		--ui-button-disabled-text: var(--ui-button-text, var(--ui-text));
		--ui-button-disabled-backdrop-filter: none;
	}
	.workspace-file-search {
		flex: 1;
		min-width: 0;
	}
	.workspace-file-search :deep(.ui-input) {
		--ui-input-height: var(--workspace-control-height);
		--ui-control-padding-inline: 3px;
		--ui-control-gap: 5px;
		--ui-control-radius: 6px;
		--ui-input-font-size: 13px;
		background: color-mix(in srgb, var(--ui-text) 3%, var(--ui-surface));
	}
	.workspace-file-search :deep(.ui-input:focus-within) {
		background: var(--ui-surface);
		box-shadow: 0 0 0 2px color-mix(in srgb, var(--ui-primary) 12%, transparent);
	}
	.workspace-file-search :deep(input::-webkit-search-cancel-button) {
		appearance: none;
	}
	.workspace-file-search .workspace-file-search-action {
		--ui-button-height: calc(var(--workspace-control-height) - 8px);
		--ui-button-radius: 4px;
		--ui-button-text: var(--ui-muted);
	}
	.workspace-file-search .workspace-file-search-submit {
		--ui-button-text: var(--ui-primary);
	}
	.workspace-file-search .workspace-file-search-submit:disabled:not([aria-busy]) {
		opacity: 1;
	}
	[data-files-only] .workspace-file-tools {
		gap: 6px;
	}
	[data-files-only] .workspace-file-header {
		grid-template-columns: auto minmax(0, 1fr);
		gap: 8px;
		padding: 11px 14px;
		border-bottom: 0;
		background: var(--ui-surface);
	}
	.workspace-file-status {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex: none;
		gap: 10px;
		min-block-size: 36px;
		padding: 4px 15px;
		color: var(--ui-muted);
		font-size: 11px;
	}
	.workspace-file-status > span {
		min-width: 0;
		flex: 0 0 auto;
		max-inline-size: 40%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.workspace-file-status-search {
		--workspace-control-height: 28px;

		display: flex;
		flex: 0 0 auto;
		justify-content: flex-end;
		min-width: 0;
	}
	.workspace-file-status-search[data-expanded] {
		flex: 1 1 0;
		max-inline-size: 320px;
	}
	.workspace-file-status-search .workspace-file-search-trigger {
		--ui-button-height: var(--workspace-control-height);
		--ui-button-text: var(--ui-muted);
	}
	/* A single row needs 28px per button, 4px between buttons and 18px of toolbar padding. */
	@container file-pane (min-width: 334px) {
		.workspace-files:not([data-files-only]) .workspace-file-tools:not(:has(> button:nth-of-type(11))) {
			--workspace-file-columns: 10;
		}
	}
	@container file-pane (min-width: 366px) {
		.workspace-files:not([data-files-only])
			.workspace-file-tools:has(> button:nth-of-type(11)):not(:has(> button:nth-of-type(12))) {
			--workspace-file-columns: 11;
		}
	}
	@container file-pane (min-width: 398px) {
		.workspace-files:not([data-files-only]) .workspace-file-tools:has(> button:nth-of-type(12)) {
			--workspace-file-columns: 12;
		}
	}
	@container file-pane (max-width: 610px) {
		[data-files-only] .workspace-file-header {
			grid-template-columns: minmax(0, 1fr);
			gap: 6px;
			padding: 10px;
		}
		[data-files-only] .workspace-file-tools {
			display: grid;
			grid-template-columns: repeat(auto-fit, minmax(var(--workspace-file-action-size), 1fr));
			justify-items: center;
		}
	}
	@container file-pane (max-width: 345px) {
		[data-files-only] .workspace-file-tools {
			gap: 4px;
		}
	}
	@media (pointer: coarse) {
		.workspace-file-tools {
			--workspace-file-action-size: var(--ui-control-height-touch, 44px);
		}
		.workspace-files:not([data-files-only]) .workspace-file-tools {
			grid-template-columns: repeat(auto-fit, minmax(var(--workspace-file-action-size), 1fr));
		}
	}
	.workspace-file-drop {
		position: absolute;
		inset: 6px;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 12px;
		border: 2px dashed var(--ui-primary);
		border-radius: 12px;
		background: color-mix(in srgb, var(--ui-surface) 92%, transparent);
		color: var(--ui-primary);
		pointer-events: none;
		z-index: 2;
	}
	.workspace-search-limit {
		margin: 0;
		padding: 5px 10px;
		font-size: 11px;
		color: var(--ui-muted);
	}
</style>
