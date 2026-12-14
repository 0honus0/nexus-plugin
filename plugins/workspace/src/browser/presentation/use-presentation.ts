import { useWorkspaceFileWindow } from '../workspace-file-window.js';
import { computed, inject, ref, watch, onScopeDispose } from 'vue';
import { useMediaQuery } from '@vueuse/core';
import {
	FolderOpen,
	Keyboard,
	Gauge,
	Zap,
	Server,
	Palette,
	Settings2,
	GripHorizontal,
	Check,
	Square,
	SquareCheck,
	RotateCcw,
} from '@lucide/vue';
import {
	keyboardOpenKey,
	type PresentationContext,
	type NavigationItem,
	type WorkspaceTool,
} from './presentation-types';
import { useWorkspaceLayout } from './use-workspace-layout';
import type { WorkspacePane } from '../../shared/workspace-layout-types';
import { useWorkspaceCatalog } from '../catalog/workspace-catalog';

export function usePresentation(context: () => PresentationContext, predictionEnabled: () => boolean) {
	const files = useWorkspaceFileWindow();
	const layout = useWorkspaceLayout({
		get filesAvailable() {
			return !!files.value;
		},

		get ctx() {
			return context().ctx;
		},

		get view() {
			return context().view;
		},

		get i18n() {
			return context().i18n;
		},

		get active() {
			return context().active;
		},

		get session() {
			return context().session;
		},
	});
	const { config, toolOpen, panelVisibility, locked, loaded } = layout;
	const catalog = useWorkspaceCatalog();
	const keyboardOpen = inject(keyboardOpenKey)!;
	const compact = computed(() => layout.profile.value === 'compact');
	const connectionStatusOpen = ref(false);
	const connectionStatusText = computed(() => {
		const { i18n, transport } = context();
		const { t, n } = i18n;
		const enabled = transport.canInput.value && predictionEnabled();
		let echo = enabled ? 'connectionStatus.enabled' : 'connectionStatus.disabled';
		if (catalog.state.value.preferences.localEcho === 'auto')
			echo = enabled ? 'connectionStatus.autoEnabled' : 'connectionStatus.autoDisabled';
		const latency = transport.latency.value;

		const formatLatency = (ms?: number | null) =>
			ms == null ? '—' : t('connectionStatus.milliseconds', { value: n(ms) });

		return [
			[t('connectionStatus.clientHop'), formatLatency(latency?.clientMs)],
			[t('connectionStatus.sshHop'), formatLatency(latency?.sshMs)],
			[t('general.localEcho'), t(echo)],
		]
			.map(([label, value]) => t('connectionStatus.metric', { label, value }))
			.join('\n');
	});
	watch(
		[
			connectionStatusOpen,
			() => context().active && context().view.state.value.mode !== 'minimized',
			() => context().transport.attached.value,
			() => context().transport.generation.value,
		],
		([open, active, attached], _, onCleanup) => {
			if (!open || !active || !attached) return;
			const { measureLatency } = context().transport;
			measureLatency();
			const interval = setInterval(measureLatency, 5000);
			onCleanup(() => clearInterval(interval));
		},
	);
	const coarsePointer = useMediaQuery('(pointer: coarse)');
	const touched = ref(false);
	const keyboardAvailable = computed(() => compact.value || coarsePointer.value || touched.value);

	function hideSheets() {
		for (const [id, value] of Object.entries(config.value.tools))
			if (value.presentation === 'sheet') toolOpen[id as WorkspaceTool] = false;
	}

	watch(
		() => files.value?.transfersOpen.value,
		(open) => {
			if (open) hideSheets();
		},
	);
	watch([compact, () => context().active], () => {
		connectionStatusOpen.value = false;
	});

	function notePointer(event: PointerEvent) {
		if (event.pointerType === 'touch') touched.value = true;
	}

	function visible(id: WorkspaceTool) {
		if (id === 'keyboard') return keyboardAvailable.value && !!toolOpen.keyboard;
		return !!panelVisibility[id as WorkspacePane] || (!!config.value.tools[id] && !!toolOpen[id]);
	}

	function toggle(id: WorkspaceTool) {
		if (!context().active || !loaded.value) return;
		files.value?.hideTransfers();
		if (config.value.tools[id] && !panelVisibility[id as WorkspacePane]) {
			const next = !toolOpen[id];
			if (config.value.tools[id]?.presentation === 'sheet') hideSheets();
			toolOpen[id] = next;
		} else if (config.value.regions.includes(id as WorkspacePane)) layout.togglePane(id as WorkspacePane);
	}

	function sessionOption(id?: string) {
		if (!context().active || !loaded.value) return;
		if (id === 'themes') toggle('themes');
		else if (id === 'edit') layout.toggleLock();
		else if (id === 'reset') layout.reset();
		else if (id?.startsWith('region:')) {
			const pane = id.slice(7) as WorkspacePane;
			toolOpen[pane] = false;
			layout.togglePane(pane);
		}
	}

	const tools = computed<NavigationItem[]>(() => {
		const c = context(),
			t = c.i18n.t;
		const disabled = !loaded.value;
		const buttons: NavigationItem[] = [];
		for (const [id, icon] of [
			['files', FolderOpen],
			['commands', Zap],
			['status', Server],
		] as const) {
			if (!config.value.regions.includes(id)) continue;
			if (id !== 'files' && !compact.value && !config.value.tools[id]) continue;
			buttons.push({
				id,
				icon,
				label: t(id === 'commands' ? 'tools.commands' : id),
				active: visible(id),
				disabled,

				run: () => toggle(id),
			});
		}
		if (keyboardAvailable.value)
			buttons.push({
				id: 'keyboard',
				icon: Keyboard,
				label: t(compact.value ? 'keyboard' : visible('keyboard') ? 'hideKeyboard' : 'showKeyboard'),
				active: visible('keyboard'),
				disabled: disabled || (!toolOpen.keyboard && c.transport.terminalClosed.value),

				run: () => toggle('keyboard'),
			});
		buttons.push(
			{
				id: 'session-options',
				label: t('sessionOptions'),
				icon: Settings2,
				disabled,
				items: [
					{ id: 'themes', label: t('themes'), icon: Palette },
					{
						id: 'edit',
						separatorBefore: true,
						label: t(locked.value ? 'editLayout' : 'lockLayout'),
						icon: locked.value ? GripHorizontal : Check,
					},
					...config.value.regions
						.filter((id) => id !== config.value.primary)
						.map((id) => ({
							id: 'region:' + id,
							label: t(id),
							icon: panelVisibility[id] ? SquareCheck : Square,
						})),
					{ id: 'reset', label: t('resetLayout'), icon: RotateCcw, separatorBefore: true },
				],
				run: sessionOption,
			},
			{
				id: 'connection-status',
				label: t('connectionStatus.title'),
				icon: Gauge,
				disabled,
				tooltip: {
					text: connectionStatusText.value,

					onOpenChange: (open) => {
						connectionStatusOpen.value = open;
					},
				},
			},
		);
		return buttons;
	});
	const navigation = computed(() =>
		compact.value && context().active
			? tools.value.filter((item) => ['files', 'commands', 'status', 'keyboard'].includes(item.id))
			: [],
	);
	onScopeDispose(
		context().view.registerActions({
			items: () => (context().active ? tools.value.filter((item) => !navigation.value.includes(item)) : []),

			onSelect: (action, id) => tools.value.find((item) => item.id === action)?.run?.(id),
		}),
	);
	watch(
		() => [context().active, toolOpen.keyboard, layout.profile.value],
		() => context().input.modifiers.clear(),
	);
	return { ...layout, visible, navigation, keyboardAvailable, keyboardOpen, notePointer };
}
