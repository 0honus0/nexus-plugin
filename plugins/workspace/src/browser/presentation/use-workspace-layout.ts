import { panePresentationKey } from './pane-presentation';
import { paneSizes } from './pane-sizes';
import { presentationProfiles } from './presentation-defaults';
import type { PresentationProfile } from './presentation-types';
import { ref, shallowRef, watch, onScopeDispose, computed, reactive, inject, provide } from 'vue';
import type { DockviewApi, DockviewReadyEvent, DockviewWillDropEvent } from 'dockview-vue';
import type { PluginContextApi } from 'nexus-terminal/browser';
import type { PluginWindowApi } from 'nexus-terminal/browser';
import { resolveLayoutProfile } from '../layout-profile.js';
import { LayoutProfiles, type LayoutProfile } from '../../shared/layout-types.js';
import {
	WorkspaceLayoutSchema,
	type WorkspaceLayout,
	type WorkspacePane,
	type WorkspaceSessionPresentation,
	type WorkspaceTool,
} from '../../shared/workspace-layout-types';
import type { SessionInfo } from '../../shared/workspace-types';
import type { WorkspaceI18n } from '../workspace-i18n';
import { WorkspaceClient } from '../workspace-client';
import { workspaceLayoutStateKey } from './workspace-layout-state';
import { dockSizes, dockStructure, sameDockSizes, withDockSizes } from './dock-layout';

export function useWorkspaceLayout(props: {
	ctx: PluginContextApi;
	view: PluginWindowApi;
	i18n: WorkspaceI18n;
	active: boolean;
	filesAvailable: boolean;
	session: SessionInfo;
}) {
	const api = shallowRef<DockviewApi>();
	const minimumSize = reactive({ width: 0, height: 0 });
	const scales = reactive<Partial<Record<WorkspacePane, number>>>({});
	const presentation: WorkspaceSessionPresentation = { ...props.session.presentation };
	const viewport = { width: 0, height: 0 };

	/** Dockview constrains grid groups. panel.api.setConstraints is inherited but does
	 * not update Dockview's panel minima at runtime; restored group records must be
	 * replaced through group.api. Reapply after moving a pane and changing headers.
	 */
	function syncConstraints() {
		if (!api.value || applyingConstraints) return;
		applyingConstraints = true;
		try {
			const resolved = paneSizes;
			for (const group of api.value.groups) {
				const pane = group.activePanel;
				if (!pane || !(pane.id in resolved)) continue;
				const minimum = resolved[pane.id as WorkspacePane];
				const headerHeight = group.header.hidden ? 0 : Math.max(0, group.api.height - pane.api.height);
				// With the system keyboard open, keep the bottom row of a single terminal in view.
				const minimumHeight =
					pane.id === 'terminal' && api.value.groups.length === 1 && viewport.height
						? Math.min(minimum.minimumHeight + headerHeight, Math.max(64, viewport.height))
						: minimum.minimumHeight + headerHeight;
				if (group.minimumWidth !== minimum.minimumWidth || group.minimumHeight !== minimumHeight)
					group.api.setConstraints({ ...minimum, minimumHeight });
			}
		} finally {
			applyingConstraints = false;
			updateMinimumSize();
		}
	}

	function updateMinimumSize() {
		minimumSize.width = api.value?.minimumWidth ?? 0;
		minimumSize.height = api.value?.minimumHeight ?? 0;
	}

	function layoutViewport() {
		const dock = api.value;
		if (!dock) return;
		const width = Math.max(viewport.width, dock.minimumWidth);
		const height = Math.max(viewport.height, dock.minimumHeight);
		if (dock.width !== width || dock.height !== height) dock.layout(width, height);
	}

	const narrow = ref(true);
	const profile = ref<LayoutProfile>('compact');
	const config = computed<PresentationProfile>(() => {
		const base: PresentationProfile = presentationProfiles[profile.value];
		if (props.filesAvailable) return base;
		const tools = { ...base.tools };
		delete tools.files;
		return {
			...base,
			regions: base.regions.filter((id) => id !== 'files'),
			initialRegions: base.initialRegions?.filter((id) => id !== 'files'),
			tools,
		};
	});
	provide(panePresentationKey, {
		scales,

		defaultScale: (id) => config.value.defaultScales?.[id],

		changed: (id) => {
			if (props.active) capture(id);
		},
	});

	const toolOpen = reactive<Partial<Record<WorkspaceTool, boolean>>>({});
	const panelVisibility = reactive<Partial<Record<WorkspacePane, boolean>>>({});
	// The live Dockview is the draft. Keep the exact entry layout, including unsaved
	// session-local dimensions, separate from the shared layout and suspension state.
	const beforeEdit = shallowRef<Pick<WorkspaceLayout, 'dock' | 'scales' | 'tools'>>();
	const locked = computed(() => !beforeEdit.value);
	const loaded = ref(false);
	const { report } = new WorkspaceClient(props.ctx, props.ctx.signal);
	const shared = inject(workspaceLayoutStateKey)!;
	const owner = Symbol('layout-surface');
	const toolbarDraft = shallowRef<WorkspaceLayout['fileToolbar']>();
	const fileToolbar = computed({
		get: () => toolbarDraft.value ?? shared.values.get(profile.value)?.value.fileToolbar,

		set: (toolbar: WorkspaceLayout['fileToolbar']) => {
			if (props.active && !locked.value && loaded.value) toolbarDraft.value = toolbar;
		},
	});
	let generation = 0,
		restoring = false,
		applyingConstraints = false,
		disposed = false;
	let currentProfile: LayoutProfile | undefined;
	let appliedConfig: PresentationProfile | undefined;
	let currentStructure: string | undefined;
	let currentSizes: Record<string, number> = {};
	let lastGridBounds = { width: 0, height: 0 };
	let appliedStructureRevision: number | undefined;
	const subscriptions: ReturnType<DockviewApi['onDidLayoutChange']>[] = [];
	const panelSubscriptions = new Map<string, ReturnType<DockviewApi['onDidLayoutChange']>>();

	function clearPanels() {
		for (const sub of panelSubscriptions.values()) sub.dispose();
		panelSubscriptions.clear();
	}

	const visible = () => {
		const visibleIds = new Set(api.value?.panels.filter((panel) => panel.api.isVisible).map((panel) => panel.id));
		for (const id of Object.keys(paneSizes) as WorkspacePane[]) panelVisibility[id] = visibleIds.has(id);
	};

	function rememberedTools(profile: LayoutProfile): WorkspaceLayout['tools'] {
		const currentConfig: PresentationProfile = presentationProfiles[profile];
		return Object.fromEntries(
			Object.entries(currentConfig.tools)
				.filter(([, options]) => options.remember)
				.map(([id]) => [id, !!toolOpen[id as WorkspaceTool]]),
		);
	}

	function capture(changedScale?: WorkspacePane, saveEdit = false) {
		if (
			!api.value ||
			!api.value.width ||
			!api.value.height ||
			!loaded.value ||
			!locked.value ||
			restoring ||
			!currentProfile ||
			disposed
		)
			return;
		try {
			const saved = shared.values.get(currentProfile)?.value;
			// A font gesture changes no panels. Reuse the validated dock until a layout event.
			if (!saveEdit && changedScale === 'terminal' && saved) {
				const local = presentation[currentProfile];
				if (local) presentation[currentProfile] = { ...local, scales: { ...scales } };
				if (saved.scales?.terminal !== scales.terminal) {
					const next = { ...saved, scales: { ...saved.scales, terminal: scales.terminal } };
					shared.update(currentProfile, next, owner, false);
				}
				return;
			}
			const dock = api.value.toJSON();
			const sizes = dockSizes(dock);
			const gridResized = dock.grid.width !== lastGridBounds.width || dock.grid.height !== lastGridBounds.height;
			lastGridBounds = { width: dock.grid.width, height: dock.grid.height };
			const tools = rememberedTools(currentProfile);
			const structure = dockStructure(dock, tools);
			const structureChanged = structure !== currentStructure;
			const sizesChanged = !gridResized && !sameDockSizes(sizes, currentSizes);
			const layoutChanged = saveEdit || structureChanged || sizesChanged;
			const preferred = saveEdit ? undefined : presentation[currentProfile]?.sizes;
			presentation[currentProfile] = {
				sizes: layoutChanged ? { ...preferred, ...sizes } : (preferred ?? sizes),
				scales: { ...scales },
			};
			if (gridResized || layoutChanged) currentSizes = sizes;
			if (!layoutChanged && changedScale !== 'terminal') return;
			const toolbar = saveEdit ? fileToolbar.value : saved?.fileToolbar;
			const savedScales =
				changedScale === 'terminal' ? { ...saved?.scales, terminal: scales.terminal } : saved?.scales;
			const value = WorkspaceLayoutSchema.parse({
				version: 4,
				fileToolbar: toolbar?.order.length || toolbar?.hidden.length ? toolbar : undefined,
				scales: savedScales,
				tools,
				locked: true,
				dock,
			});
			if (layoutChanged) currentStructure = structure;
			shared.update(currentProfile, value, owner, structureChanged);
			appliedStructureRevision = shared.values.get(currentProfile)?.structureRevision;
		} catch (cause) {
			report(cause);
		}
	}

	onScopeDispose(
		shared.registerSession(props.session.id, () => {
			if (props.active) capture();
			return { ...presentation };
		}),
	);

	function add(id: WorkspacePane) {
		const dock = api.value;
		if (!dock) return;
		const existing = dock.getPanel(id);
		if (existing) {
			existing.api.setActive();
			return;
		}
		const position = config.value.positions?.[id];
		const reference = (position && dock.getPanel(position.reference)) || dock.panels[0];
		const panel = dock.addPanel({
			id,
			component: id,
			title: props.i18n.t(id),
			...paneSizes[id],
			...(position?.width
				? { initialWidth: Math.max(paneSizes[id].minimumWidth, dock.width * position.width) }
				: {}),
			...(position?.height
				? { initialHeight: Math.max(paneSizes[id].minimumHeight, dock.height * position.height) }
				: {}),
			...(reference
				? {
						position: {
							referencePanel: reference.id,
							direction: position?.direction ?? config.value.direction,
						},
					}
				: {}),
		});
		panel.group.header.hidden = locked.value;
		syncConstraints();
		panelSubscriptions.get(panel.id)?.dispose();
		panelSubscriptions.set(panel.id, panel.api.onDidVisibilityChange(visible));
		visible();
	}

	function defaults() {
		const dock = api.value;
		if (!dock) return;
		clearPanels();
		dock.clear();
		for (const id of config.value.initialRegions ?? config.value.regions) add(id);
		dock.getPanel(config.value.primary)?.api.setActive();
	}

	async function restore() {
		if (!api.value || disposed || !props.active || !viewport.width || !viewport.height) return;
		const target = profile.value;
		const existingEntry = shared.values.get(target);
		const sameLayout =
			loaded.value && currentProfile === target && appliedStructureRevision === existingEntry?.structureRevision;
		if (sameLayout) {
			if (appliedConfig === config.value) return;
			// An optional sheet can appear or disappear without rebuilding the terminal dock.
			const saved = existingEntry?.value;
			const wantsFiles = saved
				? !!saved.dock.panels.files
				: (config.value.initialRegions ?? config.value.regions).includes('files');
			if (!!api.value.getPanel('files') === (props.filesAvailable && wantsFiles)) {
				appliedConfig = config.value;
				return;
			}
		}
		const token = ++generation;
		loaded.value = false;
		restoring = true;
		await shared.load(target);
		const entry = shared.values.get(target);
		const saved = entry?.value;

		if (disposed || token !== generation || !props.active) return;
		appliedConfig = config.value;
		currentProfile = target;
		appliedStructureRevision = entry?.structureRevision;
		applyLayout(target, saved, presentation[target]);
	}

	function applyLayout(
		target: LayoutProfile,
		saved?: Pick<WorkspaceLayout, 'dock' | 'scales' | 'tools'>,
		local?: WorkspaceSessionPresentation[LayoutProfile],
	) {
		const dockview = api.value;
		if (!dockview) return;
		restoring = true;
		beforeEdit.value = undefined;
		toolbarDraft.value = undefined;
		for (const id of Object.keys(scales) as WorkspacePane[]) delete scales[id];
		Object.assign(scales, local?.scales ?? saved?.scales ?? {});
		if (scales.terminal === undefined && saved?.scales?.terminal !== undefined)
			scales.terminal = saved.scales.terminal;
		// Restore persisted tools per profile; transient tools keep their live state and drafts.
		for (const id of Object.keys(toolOpen) as WorkspaceTool[]) if (!config.value.tools[id]) delete toolOpen[id];
		for (const [id, options] of Object.entries(config.value.tools)) {
			const tool = id as WorkspaceTool;
			toolOpen[tool] = options.remember
				? (saved?.tools?.[tool] ?? options.defaultOpen)
				: (toolOpen[tool] ?? options.defaultOpen);
		}
		try {
			if (!saved) {
				layoutViewport();
				defaults();
			}
			const dock = saved?.dock ?? (local && dockview.toJSON());
			if (dock) {
				// Install pane minimums at the saved grid size before fitting the viewport.
				dockview.layout(dock.grid.width || viewport.width, dock.grid.height || viewport.height);
				clearPanels();
				dockview.fromJSON(local ? withDockSizes(dock, local.sizes) : dock);
				// A workspace must have its primary pane and one visible pane per group.
				if (
					!dockview.getPanel(config.value.primary) ||
					dockview.groups.some((group) => group.panels.length !== 1)
				) {
					defaults();
				} else {
					for (const panel of [...dockview.panels])
						if (!config.value.regions.includes(panel.id as WorkspacePane)) panel.api.close();
					for (const group of dockview.groups) group.header.hidden = locked.value;
					for (const panel of dockview.panels) {
						panelSubscriptions.set(panel.id, panel.api.onDidVisibilityChange(visible));
					}
				}
			}
		} catch (cause) {
			report(cause);
			layoutViewport();
			defaults();
		}
		for (const panel of dockview.panels) panel.api.setTitle(props.i18n.t(panel.id));
		dockview.updateOptions({ locked: false, disableDnd: locked.value });
		visible();
		syncConstraints();
		const preferredSizes = dockSizes(dockview.toJSON());
		layoutViewport();
		const snapshot = dockview.toJSON();
		currentStructure = dockStructure(snapshot, rememberedTools(target));
		currentSizes = dockSizes(snapshot);
		lastGridBounds = { width: snapshot.grid.width, height: snapshot.grid.height };
		presentation[target] ??= { sizes: preferredSizes, scales: { ...scales } };
		restoring = false;
		loaded.value = true;
	}

	function ready(event: DockviewReadyEvent) {
		api.value = event.api;
		subscriptions.push(
			event.api.onDidAddGroup((group) => {
				group.header.hidden = locked.value;
			}),
		);

		// Preview and commit must agree: only a split into a different group (or
		// the outer grid edge) can rearrange our single-pane groups.
		const validateDrop = (
			drop: Pick<DockviewWillDropEvent, 'kind' | 'position' | 'group' | 'getData' | 'preventDefault'>,
		) => {
			const source = drop.getData();
			if (
				locked.value ||
				(drop.kind !== 'content' && drop.kind !== 'edge') ||
				drop.position === 'center' ||
				!source ||
				source.viewId !== event.api.id ||
				source.groupId === drop.group?.id
			)
				drop.preventDefault();
		};

		subscriptions.push(event.api.onWillShowOverlay(validateDrop), event.api.onWillDrop(validateDrop));
		subscriptions.push(
			event.api.onDidLayoutChange(({ reasons }) => {
				if (applyingConstraints) return;
				syncConstraints();
				visible();
				if (props.active && (reasons.has('geometry') || reasons.has('structure'))) capture();
			}),
		);
		void restore();
	}

	function resize(width: number, height: number) {
		if (width <= 0) return;
		// 短窗口可以采用紧凑面板，标题栏只受可用宽度影响。
		narrow.value = width < LayoutProfiles.wide.minWidth;
		const next = resolveLayoutProfile(width, height);
		if (next !== profile.value) {
			if (props.active) capture();
			profile.value = next;
		}
	}

	function resizeViewport(width: number, height: number) {
		const next = { width: Math.round(width), height: Math.round(height) };
		if (next.width <= 0 || next.height <= 0 || (next.width === viewport.width && next.height === viewport.height))
			return;
		Object.assign(viewport, next);
		syncConstraints();
		if (!api.value || restoring) return;
		if (!loaded.value) {
			void restore();
			return;
		}
		layoutViewport();
		const dock = api.value.toJSON();
		lastGridBounds = { width: dock.grid.width, height: dock.grid.height };
		currentSizes = dockSizes(dock);
	}

	watch(config, () => {
		if (!props.filesAvailable) delete toolOpen.files;
		void restore();
	});
	watch(
		() => props.active,
		(active) => {
			if (active) void restore();
			else {
				capture();
				generation++;
				restoring = false;
			}
		},
	);
	watch(
		() => shared.values.get(profile.value),
		(entry) => {
			if (entry?.owner !== owner && entry?.structureRevision !== appliedStructureRevision && props.active)
				void restore();
		},
	);
	watch(
		() => props.i18n.t('terminal'),
		() => {
			if (!api.value) return;
			restoring = true;
			for (const panel of api.value.panels) panel.api.setTitle(props.i18n.t(panel.id));
			restoring = false;
		},
	);

	function syncEditing() {
		for (const group of api.value?.groups ?? []) group.header.hidden = locked.value;
		syncConstraints();
		api.value?.updateOptions({ locked: false, disableDnd: locked.value });
	}

	function toggleEditing() {
		if (!props.active || !loaded.value || !currentProfile || !api.value) return;
		if (beforeEdit.value) {
			applyLayout(currentProfile, beforeEdit.value);
			return;
		}
		beforeEdit.value = {
			dock: api.value.toJSON(),
			scales: { ...scales },
			tools: { ...toolOpen },
		};
		syncEditing();
	}

	function saveLayout() {
		const initial = beforeEdit.value;
		if (!initial || !props.active || !loaded.value || currentProfile !== profile.value) return;
		restoring = true;
		beforeEdit.value = undefined;
		syncEditing();
		restoring = false;
		capture(initial.scales?.terminal !== scales.terminal ? 'terminal' : undefined, true);
		toolbarDraft.value = undefined;
		shared.saveInBackground();
	}

	function reset() {
		if (!props.active || !loaded.value || locked.value) return;
		toolbarDraft.value = { order: [], hidden: [] };
		defaults();
	}

	function setPane(id: WorkspacePane, show: boolean) {
		if (
			!props.active ||
			locked.value ||
			!loaded.value ||
			id === config.value.primary ||
			!config.value.regions.includes(id)
		)
			return;
		const panel = api.value?.getPanel(id);
		if (!!panel === show) return;
		toolOpen[id] = false;
		if (panel) {
			panel.api.close();
			panelSubscriptions.get(id)?.dispose();
			panelSubscriptions.delete(id);
		} else add(id);
		visible();
	}

	watch(toolOpen, () => {
		if (props.active) capture();
	});

	const off = props.view.onBeforeClose(() => {
		if (props.active) capture();
		shared.saveInBackground();
	});
	onScopeDispose(() => {
		if (props.active) capture();
		shared.saveInBackground();
		disposed = true;
		generation++;
		off();
		clearPanels();
		for (const sub of subscriptions) sub.dispose();
	});
	return {
		config,
		minimumSize,
		toolOpen,
		setPane,
		fileToolbar,
		api,
		narrow,
		profile,
		locked,
		loaded,
		panelVisibility,
		ready,
		resize,
		resizeViewport,
		toggleEditing,
		saveLayout,
		reset,
	};
}
