<script setup lang="ts">
	import { ChevronDown, ChevronUp, KeyRound, X } from '@lucide/vue';
	import { UiButton, UiField, UiInput, UiSelect } from 'nexus-terminal/browser/ui';
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { sshJumpLimit, type SshRoute } from '../shared/ssh-route-types.js';

	const props = defineProps<{
		jumpOptions: readonly { value: string; label: string }[];
		proxyCredentials: readonly { value: string; label: string }[];
		disabled: boolean;
		canPick: boolean;
	}>();
	const emit = defineEmits<{ pick: [] }>();
	const route = defineModel<SshRoute>({ required: true });
	const { t } = useI18n({ useScope: 'parent' });
	const modes = ['direct', 'socks5', 'http-connect', 'jump'] as const;
	type Mode = (typeof modes)[number];
	const options = computed(() => modes.map((value) => ({ value, label: t('route.modes.' + value) })));
	const drafts = new Map<Mode, SshRoute>();
	const mode = computed({
		get: () => (route.value.kind === 'proxy' ? route.value.protocol : route.value.kind),

		set(value: Mode) {
			const previous = route.value;
			drafts.set(previous.kind === 'proxy' ? previous.protocol : previous.kind, previous);
			const saved = drafts.get(value);
			if (saved) route.value = saved;
			else if (value === 'direct') route.value = { kind: 'direct' };
			else if (value === 'jump') route.value = { kind: 'jump', connectionIds: [] };
			else
				route.value = {
					kind: 'proxy',
					protocol: value,
					host: '',
					port: value === 'socks5' ? 1080 : 8080,
					credentialId: null,
				};
		},
	});
	const selected = computed(() => (route.value.kind === 'jump' ? route.value.connectionIds : []));
	const available = computed(() => props.jumpOptions.filter(({ value }) => !selected.value.includes(value)));

	const getLabel = (id: string) =>
		props.jumpOptions.find(({ value }) => value === id)?.label ?? t('route.missingJump');

	function setJumps(connectionIds: string[]) {
		route.value = { kind: 'jump', connectionIds };
	}

	function move(index: number, offset: number) {
		const ids = [...selected.value];
		const other = index + offset;
		if (props.disabled || other < 0 || other >= ids.length) return;
		[ids[index], ids[other]] = [ids[other], ids[index]];
		setJumps(ids);
	}
</script>

<template>
	<UiField :label="t('route.mode')" v-slot="{ id }">
		<UiSelect :id="id" v-model="mode" :options="options" block :disabled="disabled" />
	</UiField>
	<template v-if="route.kind === 'proxy'">
		<div class="connections-form-address">
			<UiField :label="t('route.proxyHost')" v-slot="{ id }">
				<UiInput
					:id="id"
					v-model="route.host"
					required
					maxlength="253"
					autocomplete="off"
					:disabled="disabled"
				/>
			</UiField>
			<span class="connections-address-separator" aria-hidden="true">:</span>
			<UiField :label="t('port')" v-slot="{ id }">
				<UiInput
					:id="id"
					:model-value="String(route.port || '')"
					type="number"
					inputmode="numeric"
					required
					min="1"
					max="65535"
					step="1"
					:disabled="disabled"
					@update:model-value="route.port = Number($event)"
				/>
			</UiField>
		</div>
		<UiField :label="t('route.proxyCredential')" v-slot="{ id }">
			<div class="connections-credential">
				<UiSelect
					:id="id"
					:model-value="route.credentialId ?? 'none'"
					:options="proxyCredentials"
					block
					:disabled="disabled"
					@update:model-value="route.credentialId = $event === 'none' ? null : ($event ?? null)"
				/>
				<UiButton
					icon-only
					appearance="soft"
					:disabled="disabled || !canPick"
					:aria-label="t('pickCredential')"
					@click="emit('pick')"
				>
					<KeyRound :size="16" aria-hidden="true" />
				</UiButton>
			</div>
		</UiField>
	</template>
	<template v-else-if="route.kind === 'jump'">
		<ol v-if="selected.length" class="connections-jump-list">
			<li v-for="(id, index) in selected" :key="id">
				<span class="connections-jump-position" aria-hidden="true">{{ index + 1 }}</span>
				<span class="connections-jump-label" :title="getLabel(id)">{{ getLabel(id) }}</span>
				<div class="connections-jump-actions">
					<UiButton
						appearance="ghost"
						icon-only
						density="compact"
						:disabled="disabled || index === 0"
						:aria-label="t('route.moveUp', { name: getLabel(id) })"
						@click="move(index, -1)"
						><ChevronUp :size="15"
					/></UiButton>
					<UiButton
						appearance="ghost"
						icon-only
						density="compact"
						:disabled="disabled || index === selected.length - 1"
						:aria-label="t('route.moveDown', { name: getLabel(id) })"
						@click="move(index, 1)"
						><ChevronDown :size="15"
					/></UiButton>
					<UiButton
						appearance="ghost"
						icon-only
						density="compact"
						:disabled="disabled"
						:aria-label="t('route.removeJump', { name: getLabel(id) })"
						@click="setJumps(selected.filter((value) => value !== id))"
						><X :size="15"
					/></UiButton>
				</div>
			</li>
		</ol>
		<UiField :label="t('route.addJump')" v-slot="{ id }">
			<UiSelect
				:id="id"
				:model-value="''"
				:options="available"
				:placeholder="t('route.chooseJump')"
				block
				:disabled="disabled || !available.length || selected.length >= sshJumpLimit"
				@update:model-value="$event && setJumps([...selected, $event])"
			/>
		</UiField>
	</template>
</template>
