<script setup lang="ts">
	import './connection-catalog.css';
	import { computed, ref } from 'vue';
	import {
		CircleAlert,
		FolderOpen,
		LoaderCircle,
		Monitor,
		Plus,
		ScreenShare,
		Search,
		Server,
		X,
		Zap,
	} from '@lucide/vue';
	import { UiButton, UiCard, UiInput, UiLoadingTiles, UiSelect } from 'nexus-terminal/browser/ui';
	import { type Connection } from '@nexus-terminal/connections/connections-client-api';
	import type { ConnectionViewText } from './connection-view-types.js';
	import ConnectionGroups from './ConnectionGroups.vue';
	import { groupConnections } from './group-connections.mjs';
	const props = defineProps<{
		connections: Connection[];
		connectionsAvailable: boolean;
		desktopAvailable: boolean;
		connectionsLoaded: boolean;
		connectionsReadFailed: boolean;
		connecting: boolean;
		selected: string;
		filesOnly?: boolean;
		i18n: ConnectionViewText;
	}>();
	const emit = defineEmits<{
		connect: [id: string];
		create: [];
		manage: [];
		retry: [];
	}>();
	const { t, n } = props.i18n;
	const createLabel = computed(() => t(props.filesOnly ? 'quickConnect.title' : 'addConnection'));
	const search = ref(''),
		type = ref('all');
	const searchField = ref<HTMLElement>();
	const query = computed(() => search.value.trim().toLocaleLowerCase());

	function clearSearch() {
		search.value = '';
		searchField.value?.querySelector('input')?.focus();
	}

	const icons = { ssh: Server, rdp: Monitor, vnc: ScreenShare };
	const typeOptions = computed(() => [
		{ value: 'all', label: t('allTypes') },
		...(['ssh', 'rdp', 'vnc'] as const).map((value) => ({
			value,
			label: t('connectionTypes.' + value),
		})),
	]);

	const address = (connection: Connection) =>
		`${connection.host.includes(':') ? '[' + connection.host + ']' : connection.host}:${connection.port}`;

	const groups = computed(() => {
		const visible = props.connections.filter(
			(connection) =>
				(type.value === 'all' || connection.type === type.value) &&
				(!query.value ||
					[connection.name, address(connection), ...connection.tags].some((value) =>
						value.toLocaleLowerCase().includes(query.value),
					)),
		);
		return groupConnections(
			visible.sort((a, b) => a.name.localeCompare(b.name)),
			(connection) => connection.tags,
		);
	});
	const openingGroups = computed(() => {
		if (!props.connecting) return undefined;
		const connection = props.connections.find(({ id }) => id === props.selected);
		return connection && (connection.tags.length ? connection.tags : ['']);
	});
</script>
<template>
	<div class="workspace-home">
		<div class="workspace-home-content">
			<header
				v-if="!filesOnly || connections.length"
				class="workspace-home-toolbar"
				:data-files-only="filesOnly || undefined"
			>
				<h2 v-if="!filesOnly">{{ t('connectionDirectory') }}</h2>
				<div v-if="connections.length" class="workspace-home-filters">
					<div ref="searchField" class="workspace-home-search">
						<UiInput
							v-model="search"
							:placeholder="t('searchConnections')"
							:aria-label="t('searchConnections')"
						>
							<template #leading><Search :size="16" /></template>
							<template v-if="search" #trailing>
								<UiButton
									class="workspace-home-clear-search"
									appearance="ghost"
									icon-only
									:aria-label="t('tools.clearSearch')"
									:title="t('tools.clearSearch')"
									@pointerdown.prevent
									@click="clearSearch"
									><X :size="14" />
								</UiButton>
							</template>
						</UiInput>
					</div>
					<UiSelect v-if="!filesOnly" v-model="type" :options="typeOptions" :aria-label="t('filterType')" />
				</div>
				<UiButton
					v-if="connections.length"
					class="workspace-home-add"
					tone="primary"
					appearance="soft"
					icon-only
					:disabled="!connectionsAvailable || connecting"
					:aria-label="createLabel"
					:title="createLabel"
					@click="emit('create')"
				>
					<Plus :size="18" aria-hidden="true" />
				</UiButton>
			</header>
			<slot name="suspended" />
			<div
				class="workspace-home-groups"
				:aria-busy="connectionsAvailable && !connectionsLoaded && !connectionsReadFailed"
			>
				<div v-if="!connectionsLoaded" class="workspace-home-empty">
					<p v-if="!connectionsAvailable" role="status">{{ t('connectionsUnavailable') }}</p>
					<template v-else-if="connectionsReadFailed">
						<p>{{ t('connectionsReadFailed') }}</p>
						<UiButton @click="emit('retry')">{{ t('retryConnections') }}</UiButton>
					</template>
					<UiLoadingTiles v-else :label="t('loadingConnections')" />
				</div>
				<ConnectionGroups
					v-show="groups.size"
					:groups="groups"
					:ungrouped="t('ungrouped')"
					:query="query"
					:format-count="n"
					:keep-open="openingGroups"
					v-slot="{ tag }"
				>
					<div :class="filesOnly ? 'workspace-file-connections' : 'workspace-connections'">
						<UiCard
							v-for="connection in groups.get(tag)"
							:key="connection.id"
							class="workspace-connection-card"
							:class="{ 'workspace-file-connection-card': filesOnly }"
							:data-protocol="connection.type"
							:title="connection.name"
							:description="address(connection)"
							:action-label="
								filesOnly && connecting && selected === connection.id
									? `${t('cancel')} · ${connection.name}`
									: filesOnly && !connection.credentialId
										? `${connection.name} · ${t('noCredential')}`
										: connection.name
							"
							:disabled="
								connection.type === 'ssh'
									? connecting && !(filesOnly && selected === connection.id)
									: !desktopAvailable
							"
							:aria-busy="connecting && selected === connection.id"
							@select="emit('connect', connection.id)"
						>
							<template #icon>
								<component
									:is="filesOnly ? FolderOpen : icons[connection.type]"
									:size="23"
									aria-hidden="true"
								/>
							</template>
							<template
								v-if="
									!filesOnly &&
									((connection.type !== 'ssh' && !desktopAvailable) ||
										(connection.type !== 'vnc' && !connection.credentialId))
								"
								#tags
							>
								<span
									v-if="connection.type !== 'ssh' && !desktopAvailable"
									class="workspace-connection-hint"
									>{{ t('unsupportedConnection') }}</span
								>
								<span v-else class="workspace-connection-hint">{{ t('noCredential') }}</span>
							</template>
							<template #title-end>
								<LoaderCircle
									v-if="filesOnly && connecting && selected === connection.id"
									class="workspace-connection-spinner"
									:size="18"
									aria-hidden="true"
								/>
								<component
									v-else-if="filesOnly"
									:is="connection.credentialId ? Zap : CircleAlert"
									class="workspace-file-connection-status"
									:data-ready="!!connection.credentialId"
									:size="18"
									aria-hidden="true"
								/>
								<span v-else class="workspace-protocol">
									<span
										:class="{
											'workspace-protocol__label--hidden':
												connecting && selected === connection.id,
										}"
										>{{ t('connectionTypes.' + connection.type) }}</span
									>
									<LoaderCircle
										v-if="connecting && selected === connection.id"
										class="workspace-connection-spinner"
										:size="16"
										aria-hidden="true"
									/>
								</span>
							</template>
						</UiCard>
					</div>
				</ConnectionGroups>
				<div v-if="connectionsLoaded && !connections.length" class="workspace-home-empty-card">
					<span class="workspace-home-empty-card__icon" aria-hidden="true"><Server :size="24" /></span>
					<h3>{{ t('emptyConnections') }}</h3>
					<p>{{ t(filesOnly ? 'fileManagerEmptyHint' : 'emptyHint') }}</p>
					<UiButton
						class="workspace-home-add"
						tone="primary"
						appearance="solid"
						:disabled="!connectionsAvailable"
						:title="createLabel"
						@click="emit('create')"
					>
						<template #leading><Plus :size="16" /></template>{{ createLabel }}
					</UiButton>
				</div>
				<p v-else-if="connectionsLoaded && !groups.size" class="workspace-home-empty">
					{{ t('noConnectionsMatch') }}
				</p>
			</div>
		</div>
	</div>
</template>
