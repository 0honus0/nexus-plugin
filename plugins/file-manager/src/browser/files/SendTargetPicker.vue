<script setup lang="ts">
	import { computed, ref, useId } from 'vue';
	import { Check, ListX, Minus, Search, SearchX, Server, Tag, X } from '@lucide/vue';
	import { CheckboxIndicator, CheckboxRoot } from 'reka-ui';
	import { UiButton, UiEmptyState, UiInput, UiScrollArea } from 'nexus-terminal/browser/ui';
	import type { FileManagerI18n } from '../file-manager-i18n';

	interface Target {
		id: string;
		name: string;
		tags?: readonly string[];
	}

	const props = defineProps<{ targets: readonly Target[]; busy: boolean; i18n: FileManagerI18n }>();
	const selected = defineModel<string[]>({ required: true });
	const { t, n } = props.i18n;
	const labelId = useId();
	const searchId = labelId + '-search';
	const search = ref('');
	const selectedIds = computed(() => new Set(selected.value));
	const groups = computed(() => {
		const byTag = new Map<string, Target[]>();
		const untagged: Target[] = [];
		for (const target of props.targets) {
			if (!target.tags?.length) untagged.push(target);
			for (const tag of new Set(target.tags ?? [])) {
				const group = byTag.get(tag);
				if (group) group.push(target);
				else byTag.set(tag, [target]);
			}
		}
		const result = [...byTag].sort(([a], [b]) => a.localeCompare(b, props.i18n.language.value));
		if (untagged.length) result.push(['', untagged]);
		const query = search.value.trim().toLocaleLowerCase(props.i18n.language.value);
		return result
			.map(([tag, items]) => {
				const name = tag || t('filesMenu.untaggedTargets');
				const matches = name.toLocaleLowerCase(props.i18n.language.value).includes(query)
					? items
					: items.filter((target) =>
							target.name.toLocaleLowerCase(props.i18n.language.value).includes(query),
						);
				const count = matches.filter(({ id }) => selectedIds.value.has(id)).length;
				return {
					tag,
					name,
					targets: matches,
					checked: count > 0 && count === matches.length,
					partial: count > 0 && count < matches.length,
				};
			})
			.filter((group) => group.targets.length);
	});

	function toggle(ids: string[], checked: boolean) {
		const values = new Set(selected.value);
		for (const id of ids) {
			if (checked) values.add(id);
			else values.delete(id);
		}
		selected.value = [...values];
	}

	function clearSearch() {
		search.value = '';
		document.getElementById(searchId)?.focus({ preventScroll: true });
	}

	function preventSearchSubmit(event: KeyboardEvent) {
		if (!event.isComposing) event.preventDefault();
	}
</script>

<template>
	<section class="workspace-send-targets" :aria-labelledby="labelId">
		<div class="workspace-send-toolbar">
			<header class="workspace-send-header">
				<h3 :id="labelId">{{ t('filesMenu.targetServers') }}</h3>
				<div class="workspace-send-summary">
					<span role="status">{{ t('filesMenu.selectedTargets', { count: n(selected.length) }) }}</span>
					<UiButton
						class="workspace-send-clear"
						appearance="ghost"
						icon-only
						:aria-label="t('filesMenu.clearTargets')"
						:disabled="busy || !selected.length"
						@click="selected = []"
						><ListX :size="16" aria-hidden="true"
					/></UiButton>
				</div>
			</header>
			<UiInput
				:id="searchId"
				v-model="search"
				:aria-label="t('filesMenu.findTargets')"
				:placeholder="t('filesMenu.findTargets')"
				:disabled="busy"
				autocomplete="off"
				@keydown.enter="preventSearchSubmit"
			>
				<template #leading><Search :size="16" aria-hidden="true" /></template>
				<template v-if="search" #trailing>
					<UiButton
						class="workspace-send-clear"
						appearance="ghost"
						icon-only
						:aria-label="t('clearSearch')"
						:disabled="busy"
						@pointerdown.prevent
						@click="clearSearch"
						><X :size="14" aria-hidden="true"
					/></UiButton>
				</template>
			</UiInput>
		</div>
		<UiScrollArea class="workspace-send-groups" gutter="stable">
			<div v-for="group in groups" :key="group.tag" class="workspace-send-section">
				<CheckboxRoot
					class="workspace-send-choice workspace-send-group"
					:model-value="group.partial ? 'indeterminate' : group.checked"
					:disabled="busy"
					:aria-label="t('filesMenu.selectTargetGroup', { name: group.name })"
					@update:model-value="
						toggle(
							group.targets.map(({ id }) => id),
							$event === true,
						)
					"
				>
					<Tag :size="14" class="workspace-send-group-icon" aria-hidden="true" />
					<span dir="auto">{{ group.name }}</span>
					<CheckboxIndicator class="workspace-send-check" force-mount aria-hidden="true">
						<Minus v-if="group.partial" :size="12" :stroke-width="2.5" />
						<Check v-else :size="12" :stroke-width="2.5" />
					</CheckboxIndicator>
				</CheckboxRoot>
				<div class="workspace-send-options">
					<CheckboxRoot
						v-for="target in group.targets"
						:key="target.id"
						class="workspace-send-choice workspace-send-target"
						:model-value="selectedIds.has(target.id)"
						:disabled="busy"
						@update:model-value="toggle([target.id], $event === true)"
					>
						<span class="workspace-send-server-icon"><Server :size="15" aria-hidden="true" /></span>
						<span dir="auto">{{ target.name }}</span>
						<CheckboxIndicator class="workspace-send-check" force-mount aria-hidden="true">
							<Check :size="12" :stroke-width="2.5" />
						</CheckboxIndicator>
					</CheckboxRoot>
				</div>
			</div>
			<UiEmptyState v-if="!groups.length" class="workspace-send-empty" :title="t('filesMenu.noTargets')">
				<template #icon><SearchX :size="17" aria-hidden="true" /></template>
			</UiEmptyState>
		</UiScrollArea>
	</section>
</template>

<style scoped>
	.workspace-send-targets {
		display: flex;
		min-block-size: 0;
		min-inline-size: 0;
		flex: 1;
		flex-direction: column;
		gap: 8px;
	}
	.workspace-send-toolbar {
		display: grid;
		flex: none;
		grid-template-columns: minmax(0, 1fr);
		gap: 6px;
		padding-inline: var(--send-panel-padding, 12px);
	}
	.workspace-send-toolbar > :deep([data-ui='input']) {
		padding-inline-end: 4px;
	}
	.workspace-send-header,
	.workspace-send-summary {
		display: flex;
		align-items: center;
		gap: 6px;
	}
	.workspace-send-header {
		min-block-size: 30px;
		flex: none;
		justify-content: space-between;
	}
	.workspace-send-header h3 {
		min-width: 0;
		margin: 0;
		font-size: 14px;
		font-weight: 600;
		line-height: 1.3;
	}
	.workspace-send-summary {
		flex: none;
		color: var(--ui-muted);
		font-size: 12px;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.workspace-send-clear {
		--ui-button-height: 28px;
		--ui-button-radius: 7px;
	}
	.workspace-send-groups {
		--send-choice-border: color-mix(in srgb, var(--ui-border) 68%, transparent);
		min-block-size: 0;
		flex: 1;
		padding: 0 calc(var(--send-panel-padding, 12px) - 3px) var(--send-panel-padding, 12px)
			var(--send-panel-padding, 12px);
	}
	.workspace-send-section + .workspace-send-section {
		margin-block-start: 9px;
	}
	.workspace-send-options {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 5px;
	}
	.workspace-send-choice {
		display: grid;
		width: 100%;
		min-inline-size: 0;
		grid-template-columns: 27px minmax(0, 1fr) 16px;
		align-items: center;
		gap: 8px;
		padding: 5px 9px;
		border: 1px solid transparent;
		border-radius: 9px;
		background: transparent;
		color: var(--ui-text);
		font: inherit;
		line-height: 1.4;
		text-align: start;
		overflow-wrap: anywhere;
		cursor: pointer;
	}
	.workspace-send-choice:focus-visible {
		outline: 2px solid var(--ui-primary);
		outline-offset: -2px;
	}
	.workspace-send-choice:disabled {
		opacity: 0.58;
		cursor: default;
	}
	.workspace-send-group {
		min-block-size: 32px;
		margin-block-end: 3px;
		color: var(--ui-muted);
		font-size: 12px;
		font-weight: 600;
	}
	.workspace-send-group-icon {
		justify-self: center;
	}
	.workspace-send-target {
		min-block-size: 40px;
		border-color: var(--send-choice-border);
		background: var(--ui-surface);
		font-size: 13px;
		font-weight: 540;
	}
	.workspace-send-choice:not(:disabled):hover,
	.workspace-send-target[data-state='checked'] {
		border-color: color-mix(in srgb, var(--ui-primary) 35%, var(--ui-border));
		background: color-mix(in srgb, var(--ui-primary) 8%, var(--ui-surface));
	}
	.workspace-send-server-icon,
	.workspace-send-check {
		display: grid;
		place-items: center;
	}
	.workspace-send-server-icon {
		block-size: 27px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--ui-primary) 9%, var(--ui-surface));
		color: var(--ui-primary);
	}
	.workspace-send-check {
		box-sizing: border-box;
		inline-size: 16px;
		block-size: 16px;
		border: 1px solid var(--ui-border);
		border-radius: 5px;
		background: var(--ui-surface);
		color: transparent;
	}
	.workspace-send-check:is([data-state='checked'], [data-state='indeterminate']) {
		border-color: var(--ui-primary);
		background: var(--ui-primary);
		color: var(--ui-primary-text);
	}
	.workspace-send-empty {
		gap: 7px;
		padding: 14px 8px;
		color: var(--ui-muted);
	}
	.workspace-send-empty :deep([data-ui-part='empty-state-icon']) {
		width: 32px;
		height: 32px;
		border-radius: 9px;
	}
	@media (pointer: coarse) {
		.workspace-send-target {
			min-block-size: 44px;
		}
	}
	@container workspace-send (max-width: 612px) {
		.workspace-send-toolbar {
			grid-template-columns: minmax(0, 1fr) auto;
			align-items: center;
			gap: 5px;
		}
		.workspace-send-header {
			grid-area: 1 / 2;
		}
		.workspace-send-header h3 {
			display: none;
		}
		.workspace-send-summary {
			gap: 2px;
			font-size: 11px;
		}
		.workspace-send-toolbar > :deep([data-ui='input']) {
			grid-area: 1 / 1;
		}
	}
</style>
