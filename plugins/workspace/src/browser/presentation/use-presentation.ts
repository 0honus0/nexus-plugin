import { useWorkspaceFileWindow } from '../workspace-file-window.js';
import { computed, ref, watch, onScopeDispose } from 'vue';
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
import type { PresentationContext } from './presentation-types';
import type { WindowAction } from 'nexus-terminal/browser';
import type { NavigationItem, WorkspaceTool } from './presentation-types';
import { useWorkspaceLayout } from './use-workspace-layout';
import type { WorkspacePane } from '../../shared/workspace-layout-types';
import { useWorkspaceCatalog } from '../catalog/workspace-catalog';

export function usePresentation(context: () => PresentationContext, predictionEnabled: () => boolean) {
	const layout = useWorkspaceLayout({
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
	const wideKeyboard = computed(() => layout.profile.value === 'wide' && (coarsePointer.value || touched.value));
	const keyboardAvailable = computed(() => layout.profile.value === 'compact' || wideKeyboard.value);
	const keyboardDisabled = computed(
		() => !loaded.value || (!toolOpen.keyboard && context().transport.terminalClosed.value),
	);
	const files = useWorkspaceFileWindow();
	watch(
		() => files.value?.transfersOpen.value,
		(open) => {
			if (!open) return;
			for (const [id, value] of Object.entries(config.value.tools))
				if (value.presentation === 'sheet') toolOpen[id as WorkspaceTool] = false;
		},
	);

	function notePointer(event: PointerEvent) {
		if (event.pointerType === 'touch') touched.value = true;
	}

	function visible(id: WorkspaceTool) {
		if (id === 'keyboard') return keyboardAvailable.value && !!toolOpen.keyboard;
		return !!panelVisibility[id as WorkspacePane] || (!!config.value.tools[id] && !!toolOpen[id]);
	}

	function toggle(id: WorkspaceTool) {
		if (!loaded.value) return;
		files.value?.hideTransfers();
		if (config.value.tools[id] && !panelVisibility[id as WorkspacePane]) {
			const next = !toolOpen[id];
			if (config.value.tools[id]?.presentation === 'sheet')
				for (const [key, value] of Object.entries(config.value.tools))
					if (value.presentation === 'sheet') toolOpen[key as WorkspaceTool] = false;
			toolOpen[id] = next;
		} else if (config.value.regions.includes(id as WorkspacePane)) layout.togglePane(id as WorkspacePane);
	}

	function toggleKeyboard() {
		if (keyboardAvailable.value && !keyboardDisabled.value) toggle('keyboard');
	}

	const actions = computed<WindowAction[]>(() => {
		const c = context(),
			t = c.i18n.t;
		if (!c.active) return [];
		return [
			...(wideKeyboard.value
				? [
						{
							id: 'keyboard',
							label: t(visible('keyboard') ? 'hideKeyboard' : 'showKeyboard'),
							icon: Keyboard,
							disabled: keyboardDisabled.value,
						},
					]
				: []),
			{
				id: 'connection-status',
				label: t('connectionStatus.title'),
				icon: Gauge,
				disabled: !loaded.value,
				tooltip: {
					text: connectionStatusText.value,

					onOpenChange: (open) => {
						connectionStatusOpen.value = open;
					},
				},
			},
			{
				id: 'session-options',
				label: t('sessionOptions'),
				icon: Settings2,
				disabled: !loaded.value,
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
			},
		];
	});
	onScopeDispose(
		context().view.registerActions({
			items: actions,

			onSelect: (action, id) => {
				if (!context().active || !loaded.value) return;
				if (action === 'keyboard') {
					toggleKeyboard();
					return;
				}
				if (id === 'themes') {
					toggle('themes');
					return;
				}
				if (id === 'edit') layout.toggleLock();
				else if (id === 'reset') layout.reset();
				else if (id?.startsWith('region:')) {
					const pane = id.slice(7) as WorkspacePane;
					toolOpen[pane] = false;
					layout.togglePane(pane);
				}
			},
		}),
	);
	watch(
		() => [context().active, toolOpen.keyboard, layout.profile.value],
		() => context().input.modifiers.clear(),
	);
	const navigation = computed(() => {
		const c = context(),
			t = c.i18n.t;
		const definitions: Record<string, NavigationItem> = {
			...Object.fromEntries(
				(
					[
						['commands', Zap],
						['status', Server],
					] as const
				).map(([id, icon]) => [
					id,
					{
						id,
						label: id === 'status' ? t('status') : t('tools.' + id),
						icon,
						active: visible(id),
						disabled: !loaded.value,

						run: () => toggle(id),
					},
				]),
			),
			files: {
				id: 'files',
				label: t('files'),
				icon: FolderOpen,
				active: visible('files'),
				disabled: !loaded.value,

				run: () => toggle('files'),
			},
			keyboard: {
				id: 'keyboard',
				label: t('keyboard'),
				icon: Keyboard,
				active: visible('keyboard'),
				disabled: keyboardDisabled.value,

				run: toggleKeyboard,
			},
		};
		return config.value.navigation.items.flatMap((id) => (definitions[id] ? [definitions[id]] : []));
	});
	return { ...layout, visible, navigation, keyboardAvailable, notePointer };
}
