<script setup lang="ts">
	import { RotateCcw } from '@lucide/vue';
	import {
		UiButton,
		UiDialog,
		UiFormRow,
		UiSection,
		UiSelect,
		UiSlider,
		type UiThemeMode,
	} from 'nexus-terminal/browser/ui';
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import ThemeColorInput from './ThemeColorInput.vue';
	import { messages } from './messages.js';
	import {
		colorFields,
		defaultProfiles,
		maxRadius,
		minRadius,
		modes,
		radiusFields,
		type ThemeProfile,
		type ThemeProfiles,
	} from './theme-preferences.js';

	const profiles = defineModel<ThemeProfiles>({ required: true });
	const { t } = useI18n({ useScope: 'local', messages });
	const mode = ref<UiThemeMode>('dark');
	const confirming = ref(false);
	const profile = computed(() => profiles.value[mode.value]);
	const options = computed(() => modes.map((value) => ({ value, label: t('mode.' + value) })));

	function select(value: string | undefined): void {
		if (value === 'light' || value === 'dark') mode.value = value;
	}

	function update(next: ThemeProfile): void {
		profiles.value = { ...profiles.value, [mode.value]: next };
	}

	function reset() {
		update(defaultProfiles[mode.value]);
		confirming.value = false;
	}

	function setColor(field: keyof ThemeProfile['colors'], value: string): void {
		update({ ...profile.value, colors: { ...profile.value.colors, [field]: value } });
	}

	function setRadius(field: keyof ThemeProfile['radii'], value: number): void {
		update({ ...profile.value, radii: { ...profile.value.radii, [field]: value } });
	}
</script>

<template>
	<div class="theme-editor">
		<div class="theme-editor__bar">
			<UiFormRow class="theme-editor__row theme-editor__mode" :label="t('profile')" v-slot="field">
				<UiSelect
					:id="field.id"
					:aria-label="t('profile')"
					:model-value="mode"
					:options="options"
					@update:model-value="select"
				/>
			</UiFormRow>
			<UiButton class="theme-editor__reset" @click="confirming = true">
				<RotateCcw :size="14" />{{ t('reset') }}
			</UiButton>
		</div>
		<p class="theme-editor__help">{{ t('apply', { theme: t('custom.' + mode) }) }}</p>
		<UiSection appearance="panel" :title="t('palette')">
			<div class="theme-editor__rows">
				<UiFormRow
					v-for="color in colorFields"
					:key="mode + color"
					class="theme-editor__row"
					:label="t('colors.' + color)"
					v-slot="field"
				>
					<ThemeColorInput
						:id="field.id"
						:picker-label="t('picker', { color: t('colors.' + color) })"
						:model-value="profile.colors[color]"
						@update:model-value="setColor(color, $event)"
					/>
				</UiFormRow>
			</div>
		</UiSection>
		<UiSection appearance="panel" :title="t('corners')">
			<div class="theme-editor__rows">
				<UiFormRow
					v-for="radius in radiusFields"
					:key="radius"
					class="theme-editor__row"
					:label="t('radii.' + radius)"
					v-slot="field"
				>
					<div class="theme-editor__range">
						<UiSlider
							:id="field.id"
							:aria-label="t('radii.' + radius)"
							:aria-valuetext="`${profile.radii[radius]} px`"
							:min="minRadius"
							:max="maxRadius"
							:model-value="profile.radii[radius]"
							@update:model-value="setRadius(radius, $event)"
						/>
						<output :for="field.id" aria-hidden="true">{{ profile.radii[radius] }} px</output>
					</div>
				</UiFormRow>
			</div>
		</UiSection>
	</div>
	<UiDialog
		v-model:open="confirming"
		size="sm"
		:title="t('resetTitle', { theme: t('custom.' + mode) })"
		:close-label="t('close')"
		:description="t('resetDescription')"
	>
		<template #footer>
			<UiButton @click="confirming = false">{{ t('cancel') }}</UiButton>
			<UiButton appearance="solid" tone="primary" @click="reset">{{ t('reset') }}</UiButton>
		</template>
	</UiDialog>
</template>

<style scoped>
	.theme-editor {
		display: grid;
		container-type: inline-size;
		gap: 14px;
		padding: clamp(12px, 4%, 24px);
	}
	.theme-editor__bar {
		--_theme-bar-control-width: 100px;
		--_theme-bar-control-height: 32px;
		--_theme-bar-control-font-size: 12.5px;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 8px 16px;
	}
	.theme-editor__reset {
		--ui-button-height: var(--_theme-bar-control-height);
		--ui-button-font-size: var(--_theme-bar-control-font-size);
		--ui-button-padding-inline: 11px;
		--ui-button-gap: 6px;
		min-inline-size: var(--_theme-bar-control-width);
	}
	.theme-editor__help {
		margin: 0;
		color: var(--ui-muted);
		font-size: 13px;
		line-height: 1.5;
	}
	.theme-editor__rows {
		display: grid;
	}
	.theme-editor__row {
		--ui-form-label-basis: 0%;
		--ui-form-control-width: clamp(100px, 27cqi, 132px);
		flex-wrap: nowrap;
		gap: 8px;
		overflow-wrap: anywhere;
	}
	.theme-editor__row:not(.theme-editor__mode) {
		min-height: 50px;
		padding-block: 5px;
	}
	.theme-editor__row + .theme-editor__row {
		border-block-start: 1px solid color-mix(in srgb, var(--ui-border) 75%, transparent);
	}
	.theme-editor__mode {
		--ui-form-control-width: var(--_theme-bar-control-width);
		--ui-select-height: var(--_theme-bar-control-height);
		--ui-select-font-size: var(--_theme-bar-control-font-size);
	}
	@media (pointer: coarse) {
		.theme-editor__bar {
			--_theme-bar-control-height: 34px;
		}
	}
	.theme-editor__range {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 4ch;
		align-items: center;
		gap: 10px;
		width: clamp(124px, 42cqi, 208px);
	}
	.theme-editor__range output {
		color: var(--ui-muted);
		font-size: 13px;
		font-variant-numeric: tabular-nums;
		text-align: end;
		white-space: nowrap;
	}
</style>
