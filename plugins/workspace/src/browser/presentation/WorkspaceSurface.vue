<script setup lang="ts">
	import { computed, ref, shallowReactive, type ComponentPublicInstance } from 'vue';
	import { useResizeObserver } from '@vueuse/core';
	import { DockviewVue, type DockviewOptions } from 'dockview-vue';
	import { Check, ChevronDown, GripHorizontal, RotateCcw, X } from '@lucide/vue';
	import { UiButton, UiDialog, UiDropdownMenu, UiTransition } from 'nexus-terminal/browser/ui';
	import type { ToolbarLayout } from '@nexus-terminal/file-manager/file-manager-api';
	import type { WorkspacePane } from '../../shared/workspace-layout-types';
	import type { PresentationContext, PresentationItem, WorkspaceTool } from './presentation-types';
	import { usePresentation } from './use-presentation';
	import WorkspaceNavigation from './WorkspaceNavigation.vue';
	import TerminalPane from '../TerminalPane.vue';
	import WorkspaceFilePane from '../WorkspaceFilePane.vue';
	import QuickCommands from '../commands/QuickCommands.vue';
	import ServerStatus from '../status/ServerStatus.vue';
	import TerminalAppearance from '../appearance/TerminalAppearance.vue';
	import TerminalKeyboard from '../terminal/TerminalKeyboard.vue';
	const props = defineProps<{ context: PresentationContext }>();
	const predictionEnabled = ref(false);
	const presentation = usePresentation(
		() => props.context,
		() => predictionEnabled.value,
	);
	const {
		config,
		toolOpen,
		navigation,
		locked,
		saveLayout,
		setPane,
		availablePanes,
		fileToolbar,
		reset,
		ready,
		resize,
		resizeViewport,
		visible,
		profile,
		panelVisibility,
		minimumSize,
		keyboardAvailable,
		keyboardOpen,
		notePointer,
	} = presentation;

	function addPane(id: string) {
		const item = availablePanes.value.find((item) => item.id === id);
		if (item) setPane(item.id, true);
	}

	const focused = computed(() => props.context.active && props.context.view.state.value.focused);
	const searchTrigger = ref<HTMLElement>();
	const inputEnabled = ref(false);
	const keyboardVisible = computed(() => visible('keyboard'));
	const statusTitle = ref<HTMLElement>();

	function bindStatusTitle(node: Element | ComponentPublicInstance | null) {
		statusTitle.value = node instanceof HTMLElement ? node : undefined;
	}

	function updatePrediction(enabled: boolean) {
		predictionEnabled.value = enabled;
	}

	function updateInput(enabled: boolean) {
		inputEnabled.value = enabled;
	}

	const definitions: PresentationItem[] = [
		{
			id: 'terminal',
			kind: 'region',
			className: 'workspace-terminal-slot',
			component: TerminalPane,

			props() {
				const { ctx, view, i18n, session, transport, recovery, input, active } = props.context;
				return {
					ctx,
					view,
					i18n,
					session,
					transport,
					recovery,
					input,
					host: props.context.host,
					profile: profile.value,
					searchTrigger: searchTrigger.value,
					active: active && visible('terminal'),
					onPredictionChange: updatePrediction,
					onInputChange: updateInput,
				};
			},
		},
		{
			id: 'files',
			kind: 'region',
			className: 'workspace-file-slot',
			component: WorkspaceFilePane,

			props() {
				const { ctx, view, session, transport, active } = props.context;
				return {
					ctx,
					session,
					active:
						active &&
						visible('files') &&
						view.state.value.mode !== 'minimized' &&
						(panelVisibility.files || focused.value),
					editing: !locked.value,
					toolbar: fileToolbar.value,

					'onUpdate:toolbar': (toolbar: ToolbarLayout) => {
						fileToolbar.value = toolbar;
					},

					sheet: !panelVisibility.files && config.value.tools.files?.presentation === 'sheet',
					terminalAvailable: transport.connected.value && !transport.terminalClosed.value,
				};
			},
		},
		{
			id: 'commands',
			kind: 'region',
			component: QuickCommands,

			props() {
				const { ctx, i18n, session } = props.context;
				return { ctx, i18n, sessionId: session.id };
			},
		},
		{
			id: 'status',
			kind: 'region',
			component: ServerStatus,

			props() {
				const { ctx, view, i18n, transport, session, host, active } = props.context;
				const shown = active && visible('status') && view.state.value.mode !== 'minimized';
				return {
					ctx,
					i18n,
					key: transport.generation.value,
					sessionId: session.id,
					host,
					titleTarget: statusTitle.value,
					connecting: shown && transport.connecting.value,
					enabled: shown && transport.connected.value && !transport.terminalClosed.value,
				};
			},
		},
		{
			id: 'themes',
			kind: 'tool',
			component: TerminalAppearance,

			props: () => ({
				i18n: props.context.i18n,
				active: focused.value && visible('themes'),
				profile: profile.value,
			}),
		},
		{
			id: 'keyboard',
			kind: 'tool',
			component: TerminalKeyboard,

			props() {
				const { input, i18n, active } = props.context;
				return {
					input,
					i18n,
					active: active && keyboardVisible.value,
					enabled: inputEnabled.value,
				};
			},
		},
	];
	const dockViewport = ref<HTMLElement>();
	const root = ref<HTMLElement>(),
		parking = ref<HTMLElement>();
	const targets = shallowReactive<Partial<Record<WorkspaceTool, HTMLElement>>>({});
	const toolTargets = shallowReactive<Partial<Record<WorkspaceTool, HTMLElement>>>({});

	function bind(id: WorkspaceTool, node: Element | ComponentPublicInstance | null, tool = false) {
		(tool ? toolTargets : targets)[id] = node instanceof HTMLElement ? node : undefined;
	}

	const regionDefinitions = definitions.filter((item) => item.kind === 'region');
	const mountedItems = computed(() =>
		definitions.filter((item) => item.kind === 'tool' || config.value.regions.includes(item.id as WorkspacePane)),
	);
	const tools = computed(() =>
		definitions.filter(
			(item) =>
				config.value.tools[item.id] &&
				!panelVisibility[item.id as WorkspacePane] &&
				(item.id !== 'keyboard' || keyboardAvailable.value),
		),
	);
	useResizeObserver(
		[root, dockViewport],
		(entries) => {
			const surface = entries.find(({ target }) => target === root.value);
			if (surface && !keyboardOpen.value) resize(surface.contentRect.width, window.innerHeight);
			const viewport = entries.find(({ target }) => target === dockViewport.value);
			const box = viewport?.borderBoxSize[0];
			if (box) resizeViewport(box.inlineSize, box.blockSize);
		},
		{ box: 'border-box' },
	);
	const theme = { name: 'nexus', className: 'workspace-dock-theme' };

	const dropOverlayModel: DockviewOptions['dropOverlayModel'] = ({ location }) =>
		location === 'content' ? { activationSize: { type: 'percentage', value: 35 } } : undefined;
</script>
<template>
	<section
		ref="root"
		class="workspace-session workspace-surface"
		:data-profile="profile"
		@pointerdown.capture="notePointer"
	>
		<WorkspaceNavigation v-if="navigation.length" :items="navigation" :label="context.i18n.t('workspaceTools')">
			<span ref="searchTrigger" class="workspace-navigation-search" />
		</WorkspaceNavigation>
		<div class="workspace-stage">
			<div v-if="!locked" class="workspace-layout-edit-bar">
				<UiDropdownMenu
					:items="availablePanes"
					align="start"
					transition="fade"
					:disabled="!availablePanes.length"
					@select="addPane"
				>
					<UiButton density="compact" :disabled="!availablePanes.length">
						{{ context.i18n.t('addModule') }}<ChevronDown :size="14" aria-hidden="true" />
					</UiButton>
				</UiDropdownMenu>
				<UiButton
					density="compact"
					appearance="ghost"
					icon-only
					:title="context.i18n.t('resetLayout')"
					:aria-label="context.i18n.t('resetLayout')"
					@click="reset"
				>
					<RotateCcw :size="15" />
				</UiButton>
				<UiButton density="compact" tone="primary" @click="saveLayout">
					<Check :size="15" />{{ context.i18n.t('save') }}
				</UiButton>
			</div>
			<div
				v-if="context.transport.terminalClosed.value && !context.transport.sshLost.value"
				class="workspace-layout-help"
			>
				{{ context.i18n.t('terminalEnded') }}
			</div>
			<div ref="dockViewport" class="workspace-dock-viewport">
				<DockviewVue
					class="workspace-dock"
					:style="{ minWidth: minimumSize.width + 'px', minHeight: minimumSize.height + 'px' }"
					:theme="theme"
					:locked="false"
					proportional-layout
					:disable-dnd="locked"
					:disable-floating-groups="true"
					single-tab-mode="fullwidth"
					dnd-strategy="pointer"
					:drop-overlay-model="dropOverlayModel"
					default-renderer="onlyWhenVisible"
					@ready="ready"
				>
					<template v-for="item in regionDefinitions" :key="item.id" #[`panel-${item.id}`]
						><div :ref="(node) => bind(item.id, node)" class="workspace-dock-anchor" :data-pane="item.id"
					/></template>
					<template #defaultTab="params">
						<UiTransition preset="drop">
							<div
								v-if="!locked"
								class="workspace-pane-grip"
								:aria-label="context.i18n.t('moveRegion', { name: context.i18n.t(params.api.id) })"
								:title="context.i18n.t('moveRegion', { name: context.i18n.t(params.api.id) })"
							>
								<GripHorizontal :size="18" />
								<span>{{ context.i18n.t(params.api.id) }}</span>
								<UiButton
									v-if="params.api.id !== config.primary"
									appearance="ghost"
									icon-only
									density="compact"
									:aria-label="
										context.i18n.t('removeModule', { name: context.i18n.t(params.api.id) })
									"
									@pointerdown.stop
									@mousedown.stop
									@click.stop="setPane(params.api.id as WorkspacePane, false)"
								>
									<X :size="14" />
								</UiButton>
							</div>
						</UiTransition>
					</template>
				</DockviewVue>
			</div>
			<template v-for="item in tools" :key="item.id">
				<UiDialog
					v-if="config.tools[item.id]?.presentation === 'sheet'"
					:open="focused && !!toolOpen[item.id]"
					:title="context.i18n.t(item.id)"
					:close-label="context.i18n.t('close')"
					class="workspace-tool-sheet"
					@update:open="toolOpen[item.id] = $event"
				>
					<template v-if="item.id === 'status'" #title="{ title }">
						<span class="workspace-status-title">
							<span>{{ title }}</span>
							<span :ref="bindStatusTitle" class="workspace-status-title__address" />
						</span>
					</template>
					<div :ref="(node) => bind(item.id, node, true)" class="workspace-sheet-anchor" />
				</UiDialog>
			</template>
			<div ref="parking" class="workspace-pane-parking" aria-hidden="true" />
			<!-- Each Teleport needs its own render block so Vue unmounts its pane once. -->
			<template v-for="item in mountedItems" :key="item.id">
				<Teleport
					v-if="parking"
					:to="
						(panelVisibility[item.id as WorkspacePane] ? targets[item.id] : toolTargets[item.id]) ?? parking
					"
					><div :class="['workspace-tool-slot', item.className]">
						<component :is="item.component" v-bind="item.props()" /></div
				></Teleport>
			</template>
		</div>
		<template v-for="item in tools" :key="item.id">
			<div
				v-if="config.tools[item.id]?.presentation === 'bottom'"
				v-show="keyboardVisible"
				:ref="(node) => bind(item.id, node, true)"
				class="workspace-bottom-tool"
			/>
		</template>
	</section>
</template>
