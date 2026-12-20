<script setup lang="ts">
	import { WorkspaceModuleError } from '../workspace-error.js';

	import { computed, onScopeDispose, ref, useId, watch } from 'vue';
	import { useEventListener } from '@vueuse/core';
	import {
		Image,
		Upload,
		Trash2,
		Plus,
		Check,
		Pencil,
		Download,
		Sparkles,
		Search,
		SlidersHorizontal,
	} from '@lucide/vue';
	import {
		UiButton,
		UiSwitch,
		UiSlider,
		UiSelect,
		UiInput,
		UiField,
		UiDialog,
		UiEmptyState,
	} from 'nexus-terminal/browser/ui';
	import type { WorkspaceI18n } from '../workspace-i18n';
	import {
		BackgroundPresetInputSchema,
		backgroundHtmlLimit,
		backgroundImageLimit,
		type BackgroundPreset,
	} from '../../shared/workspace-background-types';
	import { terminalBackgroundPresets } from '../../shared/terminal-background-presets';
	import { useBackgroundView, useWorkspaceBackground } from './workspace-background';
	import previews from './background-previews.webp';
	import BackgroundPresetPreview from './BackgroundPresetPreview.vue';
	const props = defineProps<{ i18n: WorkspaceI18n; active: boolean }>();
	const { t, n } = props.i18n;
	const background = useWorkspaceBackground();
	const { state, imageUrl, animated, loaded, busy } = background;
	const { settings, windowVisible, overlayPreview } = useBackgroundView();
	const overlayPointerId = ref<number>();
	const presetsHeading = ref<HTMLElement>();
	const imageInput = ref<HTMLInputElement>(),
		htmlInput = ref<HTMLInputElement>();
	const controlsId = useId();
	const search = ref(''),
		editing = ref(false),
		copying = ref(false),
		selected = ref<BackgroundPreset>(),
		name = ref(''),
		content = ref('');
	const gridStyle = {
		'--workspace-preview-image': 'url(' + previews + ')',
		'--workspace-preview-height': terminalBackgroundPresets.length * 100 + '%',
	};
	const presets = computed<(BackgroundPreset & { preview?: number })[]>(() =>
		[
			...terminalBackgroundPresets.map((item, index) => ({
				preview: index / Math.max(1, terminalBackgroundPresets.length - 1),
				id: item.id,
				name: t('background.presets.' + item.nameKey),
				html: item.html,
				version: 0,
			})),
			...state.value.presets,
		].filter((item) => item.name.toLowerCase().includes(search.value.toLowerCase())),
	);

	function beginOverlayPreview(event: PointerEvent) {
		if (!props.active || !loaded.value || !event.isPrimary || event.button !== 0) return;
		overlayPointerId.value = event.pointerId;
		overlayPreview.value = settings.value.overlay;
	}

	function updateOverlayPreview(value: number) {
		if (overlayPointerId.value !== undefined) overlayPreview.value = value;
	}

	function clearOverlayPreview() {
		if (overlayPointerId.value === undefined) return;
		overlayPointerId.value = undefined;
		overlayPreview.value = undefined;
	}

	function finishOverlayPreview(event: PointerEvent) {
		if (event.pointerId === overlayPointerId.value) clearOverlayPreview();
	}

	function commitOverlay(value: number) {
		void background.patch({ overlay: value });
		clearOverlayPreview();
	}

	function stopUsingPreset() {
		presetsHeading.value?.focus({ preventScroll: true });
		void background.patch({ preset: null });
	}

	useEventListener(window, 'blur', clearOverlayPreview);
	watch(
		() => props.active,
		(active) => {
			if (!active) clearOverlayPreview();
		},
	);
	let editRevision = 0;
	onScopeDispose(() => {
		editRevision++;
		clearOverlayPreview();
	});

	function edit(item?: { name: string; html: string; id: string; version: number }) {
		editRevision++;
		selected.value = item?.version ? item : undefined;
		copying.value = !!item && !item.version;
		name.value = item?.name ?? '';
		content.value = item?.html ?? '';
		editing.value = true;
	}

	async function save() {
		const revision = editRevision;
		const saved = await background.savePreset({ name: name.value, html: content.value }, selected.value);
		if (saved && revision === editRevision) editing.value = false;
	}

	async function upload(event: Event) {
		const input = event.target as HTMLInputElement,
			file = input.files?.[0];
		input.value = '';
		if (!file) return;
		if (file.size > backgroundImageLimit) {
			background.report({ code: 'WORKSPACE_BACKGROUND_TOO_LARGE' });
			return;
		}
		await background.upload(file);
	}

	async function importHtml(event: Event) {
		const input = event.target as HTMLInputElement,
			file = input.files?.[0];
		input.value = '';
		if (!file) return;
		const revision = ++editRevision;
		try {
			if (file.size > backgroundHtmlLimit) throw new WorkspaceModuleError('WORKSPACE_OPERATION_FAILED');
			const value = BackgroundPresetInputSchema.parse({
				name: file.name.replace(/\.html?$/i, ''),
				html: await file.text(),
			});
			if (revision !== editRevision) return;
			name.value = value.name;
			content.value = value.html;
			selected.value = undefined;
			copying.value = false;
			editing.value = true;
		} catch {
			if (revision === editRevision) background.report({ code: 'WORKSPACE_BACKGROUND_HTML_INVALID' });
		}
	}

	function download(item: { html: string }) {
		const url = URL.createObjectURL(new Blob([item.html], { type: 'text/html' }));
		const link = document.createElement('a');
		link.href = url;
		link.download = 'terminal-background.html';
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
</script>
<template>
	<section class="workspace-background-panel">
		<section class="workspace-background-section" :aria-labelledby="controlsId + '-settings'">
			<header class="workspace-background-section-heading">
				<h3 :id="controlsId + '-settings'">
					<SlidersHorizontal :size="16" aria-hidden="true" />
					<span>{{ t('background.settings') }}</span>
				</h3>
			</header>
			<div class="workspace-background-settings">
				<div class="workspace-background-controls">
					<div class="workspace-background-control-group">
						<label class="workspace-background-control"
							><span>{{ t('background.enabled') }}</span
							><UiSwitch
								:model-value="settings.enabled"
								:disabled="!loaded"
								:aria-label="t('background.enabled')"
								@update:model-value="background.patch({ enabled: $event })"
						/></label>
						<label class="workspace-background-control"
							><span>{{ t('background.animation') }}</span
							><UiSwitch
								:model-value="settings.animation"
								:disabled="!loaded"
								:aria-label="t('background.animation')"
								@update:model-value="background.patch({ animation: $event })"
						/></label>
					</div>
					<div class="workspace-background-control-group">
						<div class="workspace-background-control">
							<span>{{ t('background.image') }}</span>
							<div class="workspace-background-image-actions">
								<span
									v-if="imageUrl"
									class="workspace-background-image-thumb"
									:style="{
										backgroundImage: `url(${JSON.stringify(imageUrl)})`,
										backgroundSize: settings.fit,
									}"
									aria-hidden="true"
								/>
								<UiButton
									appearance="soft"
									density="compact"
									icon-only
									:title="t('background.uploadImage')"
									:aria-label="t('background.uploadImage')"
									:loading="busy"
									loading-animation="spinner"
									:disabled="!loaded"
									@click="imageInput?.click()"
									><Upload :size="15"
								/></UiButton>
								<UiButton
									appearance="soft"
									tone="danger"
									density="compact"
									icon-only
									:title="t('background.removeImage')"
									:aria-label="t('background.removeImage')"
									:disabled="busy || !state.image"
									@click="background.removeImage"
									><Trash2 :size="15"
								/></UiButton>
							</div>
						</div>
						<div class="workspace-background-control">
							<span :id="controlsId + '-fit'">{{ t('background.fit') }}</span>
							<UiSelect
								:model-value="settings.fit"
								:aria-labelledby="controlsId + '-fit'"
								density="compact"
								text-align="center"
								:disabled="!loaded"
								:options="[
									{ value: 'cover', label: t('background.cover') },
									{ value: 'contain', label: t('background.contain') },
								]"
								@update:model-value="background.patch({ fit: $event as 'cover' | 'contain' })"
							/>
						</div>
					</div>
				</div>
				<input
					ref="imageInput"
					:id="controlsId + '-image'"
					:aria-label="t('background.uploadImage')"
					type="file"
					accept="image/png,image/jpeg,image/webp,image/gif"
					hidden
					@change="upload"
				/>
				<div
					class="workspace-background-opacity"
					:data-previewing="overlayPointerId !== undefined || undefined"
				>
					<span :id="controlsId + '-overlay'">{{ t('background.overlay') }}</span>
					<div
						class="workspace-background-opacity-track"
						@pointerdown.capture="beginOverlayPreview"
						@pointerup="finishOverlayPreview"
						@pointercancel="finishOverlayPreview"
						@lostpointercapture="finishOverlayPreview"
					>
						<UiSlider
							:model-value="settings.overlay"
							:min="0"
							:max="1"
							:step="0.01"
							:disabled="!loaded"
							:aria-labelledby="controlsId + '-overlay'"
							@update:model-value="updateOverlayPreview"
							@commit="commitOverlay"
						/>
					</div>
					<output>{{ n(Math.round(settings.overlay * 100)) }}%</output>
				</div>
				<p class="workspace-background-hint">{{ t('background.motionHint') }}</p>
			</div>
		</section>
		<section class="workspace-background-section" :aria-labelledby="controlsId + '-presets'">
			<header class="workspace-background-section-heading">
				<h3 ref="presetsHeading" :id="controlsId + '-presets'" tabindex="-1">
					<Sparkles :size="16" aria-hidden="true" />
					<span>{{ t('background.library') }}</span>
				</h3>
				<UiButton
					v-if="settings.preset"
					appearance="ghost"
					density="compact"
					:disabled="!loaded"
					@click="stopUsingPreset"
					>{{ t('background.clearPreset') }}</UiButton
				>
			</header>
			<div class="workspace-library-toolbar">
				<UiInput v-model="search" density="compact" :aria-label="t('background.search')">
					<template #leading><Search :size="15" aria-hidden="true" /></template>
				</UiInput>
				<div class="workspace-library-actions">
					<UiButton
						appearance="soft"
						density="compact"
						icon-only
						:aria-label="t('background.import')"
						:disabled="!loaded"
						@click="htmlInput?.click()"
					>
						<Upload :size="16" aria-hidden="true" />
					</UiButton>
					<UiButton
						appearance="soft"
						density="compact"
						icon-only
						:aria-label="t('background.new')"
						:disabled="!loaded"
						@click="edit()"
					>
						<Plus :size="16" aria-hidden="true" />
					</UiButton>
				</div>
			</div>
			<input
				ref="htmlInput"
				:id="controlsId + '-html'"
				:aria-label="t('background.import')"
				type="file"
				accept=".html,.htm,text/html"
				hidden
				@change="importHtml"
			/>
			<div class="workspace-background-preset-grid" :style="gridStyle">
				<article
					v-for="item in presets"
					:key="item.id"
					class="workspace-background-preset"
					:class="{ 'is-active': settings.preset === item.id }"
				>
					<button
						type="button"
						class="workspace-background-preset-main"
						:disabled="!loaded"
						:aria-label="t('background.apply', { name: item.name })"
						@click="background.patch({ preset: item.id, enabled: true })"
					>
						<BackgroundPresetPreview
							:settings="settings"
							:image-url="imageUrl"
							:html="item.html"
							:preview="item.preview"
							:animated="animated"
							:active="active && windowVisible"
							:selected="settings.preset === item.id"
						/>
						<span
							v-if="settings.preset === item.id"
							class="workspace-background-preset-check"
							aria-hidden="true"
							><Check :size="13" :stroke-width="2.4"
						/></span>
					</button>
					<div class="workspace-background-preset-footer">
						<div class="workspace-background-preset-meta">
							<strong :title="item.name">{{ item.name }}</strong>
							<small>{{ t(item.version ? 'background.custom' : 'background.builtin') }}</small>
						</div>
						<div class="workspace-library-card-actions">
							<UiButton
								appearance="ghost"
								icon-only
								:title="t(item.version ? 'tools.editNamed' : 'tools.copyNamed', { name: item.name })"
								:aria-label="
									t(item.version ? 'tools.editNamed' : 'tools.copyNamed', { name: item.name })
								"
								:disabled="busy"
								@click="edit(item)"
								><Pencil :size="14"
							/></UiButton>
							<UiButton
								appearance="ghost"
								icon-only
								:title="t('background.export', { name: item.name })"
								:aria-label="t('background.export', { name: item.name })"
								@click="download(item)"
								><Download :size="14"
							/></UiButton>
							<UiButton
								v-if="item.version"
								appearance="ghost"
								tone="danger"
								icon-only
								:title="t('tools.removeNamed', { name: item.name })"
								:aria-label="t('tools.removeNamed', { name: item.name })"
								:disabled="busy"
								@click="background.removePreset(item)"
								><Trash2 :size="14"
							/></UiButton>
						</div>
					</div>
				</article>
			</div>
			<UiEmptyState v-if="!presets.length" :title="t('tools.noResults')" :icon="Image" />
		</section>
	</section>
	<UiDialog
		:open="editing"
		:title="t(copying ? 'tools.createCopy' : selected ? 'background.edit' : 'background.new')"
		:close-label="t('close')"
		@update:open="editing = $event"
	>
		<div class="workspace-editor-form">
			<UiField :label="t('tools.name')" v-slot="field"><UiInput v-model="name" :id="field.id" /></UiField
			><UiField :label="t('background.html')" v-slot="field">
				<textarea
					v-model="content"
					:id="field.id"
					class="workspace-code-input workspace-background-editor"
					spellcheck="false"
				/>
			</UiField>
		</div>
		<template #footer
			><UiButton @click="editing = false">{{ t('cancel') }}</UiButton
			><UiButton
				tone="primary"
				:loading="busy"
				:disabled="!BackgroundPresetInputSchema.safeParse({ name, html: content }).success"
				@click="save"
				>{{ t(copying ? 'tools.saveAs' : 'tools.save') }}</UiButton
			></template
		>
	</UiDialog>
</template>
