<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { Search } from '@lucide/vue';
	import { UiButton, UiInput } from 'nexus-terminal/browser/ui';
	import type { FileManagerI18n } from '../file-manager-i18n';

	interface Target {
		id: string;
		name: string;
		tags?: readonly string[];
	}

	const props = defineProps<{ targets: readonly Target[]; busy: boolean; i18n: FileManagerI18n }>();
	const selected = defineModel<string[]>({ required: true });
	const { t, n } = props.i18n;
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
			if (checked && values.size < 128) values.add(id);
			else if (!checked) values.delete(id);
		}
		selected.value = [...values];
	}
</script>

<template>
	<fieldset class="workspace-send-targets" :disabled="busy">
		<legend>{{ t('filesMenu.targetServers') }}</legend>
		<UiInput v-model="search" :aria-label="t('filesMenu.findTargets')" :placeholder="t('filesMenu.findTargets')">
			<template #leading><Search :size="14" aria-hidden="true" /></template>
		</UiInput>
		<div v-if="groups.length" class="workspace-send-groups">
			<div v-for="group in groups" :key="group.tag">
				<label class="workspace-send-group">
					<input
						type="checkbox"
						:checked="group.checked"
						:indeterminate="group.partial"
						:aria-label="t('filesMenu.selectTargetGroup', { name: group.name })"
						@change="
							toggle(
								group.targets.map(({ id }) => id),
								($event.target as HTMLInputElement).checked,
							)
						"
					/>
					<span>{{ group.name }}</span>
				</label>
				<label v-for="target in group.targets" :key="target.id" class="workspace-send-target">
					<input
						type="checkbox"
						:checked="selectedIds.has(target.id)"
						:disabled="selected.length >= 128 && !selectedIds.has(target.id)"
						@change="toggle([target.id], ($event.target as HTMLInputElement).checked)"
					/>
					<span>{{ target.name }}</span>
				</label>
			</div>
		</div>
		<p v-else>{{ t('filesMenu.noTargets') }}</p>
		<div class="workspace-send-summary">
			<span role="status">{{ t('filesMenu.selected', { count: n(selected.length) }) }}</span>
			<UiButton appearance="ghost" density="compact" :disabled="!selected.length" @click="selected = []">
				{{ t('filesMenu.clearTargets') }}
			</UiButton>
		</div>
	</fieldset>
</template>

<style scoped>
	.workspace-send-targets {
		display: grid;
		min-inline-size: 0;
		margin: 0;
		border: 0;
		padding: 0;
		gap: 8px;
	}
	.workspace-send-targets legend {
		margin-block-end: 5px;
		padding: 0;
		font-size: 13px;
		font-weight: 600;
	}
	.workspace-send-groups {
		display: grid;
		max-block-size: min(16rem, 32dvh);
		overflow: auto;
		border: 1px solid var(--ui-border);
		border-radius: 8px;
	}
	.workspace-send-group,
	.workspace-send-target {
		display: flex;
		align-items: center;
		gap: 8px;
		min-block-size: 35px;
		padding: 4px 9px;
	}
	.workspace-send-group {
		background: color-mix(in srgb, var(--ui-surface) 70%, var(--ui-border));
		font-weight: 600;
	}
	.workspace-send-target {
		padding-inline-start: 22px;
	}
	.workspace-send-summary {
		display: flex;
		align-items: center;
		justify-content: space-between;
		color: var(--ui-muted);
	}
</style>
