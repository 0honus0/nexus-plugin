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
	import ConnectionEndpoint from './ConnectionEndpoint.vue';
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
		cancel: [];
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

	const displayHost = (host: string) => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host);

	const address = (connection: Connection) => `${displayHost(connection.host)}:${connection.port}`;

	function cardDescription(connection: Connection): string {
		const endpoint = address(connection);
		return props.filesOnly ? endpoint : `${t('connectionTypes.' + connection.type)} ${endpoint}`;
	}

	function connectionWarning({ type, credentialId }: Connection): string | undefined {
		if (type !== 'ssh' && !props.desktopAvailable) return t('unsupportedConnection');
		if (type !== 'vnc' && !credentialId) return t('noCredential');
	}

	function isOpening(connection: Connection): boolean {
		return props.connecting && props.selected === connection.id;
	}

	function cardLabel(connection: Connection): string {
		if (isOpening(connection)) return `${t('cancel')} · ${connection.name}`;
		const warning = connectionWarning(connection);
		return warning ? `${connection.name} · ${warning}` : connection.name;
	}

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
			<header v-if="connections.length" class="connection-directory-toolbar">
				<div ref="searchField" class="connection-directory-search">
					<UiInput
						v-model="search"
						:placeholder="t('searchConnections')"
						:aria-label="t('searchConnections')"
					>
						<template #leading><Search :size="16" /></template>
						<template v-if="search" #trailing>
							<UiButton
								class="connection-directory-clear-search"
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
				<div class="connection-directory-actions">
					<UiSelect v-if="!filesOnly" v-model="type" :options="typeOptions" :aria-label="t('filterType')" />
					<UiButton
						class="connection-directory-add"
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
				</div>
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
					<div class="workspace-connections">
						<UiCard
							v-for="connection in groups.get(tag)"
							:key="connection.id"
							class="workspace-connection-card"
							:data-protocol="connection.type"
							:title="connection.name"
							:description="cardDescription(connection)"
							:action-label="cardLabel(connection)"
							:data-ui-tooltip="isOpening(connection) ? t('cancel') : connectionWarning(connection)"
							:disabled="
								connection.type === 'ssh' ? connecting && !isOpening(connection) : !desktopAvailable
							"
							:aria-busy="isOpening(connection)"
							@select="isOpening(connection) ? emit('cancel') : emit('connect', connection.id)"
						>
							<template #icon>
								<component
									:is="filesOnly ? FolderOpen : icons[connection.type]"
									:size="23"
									aria-hidden="true"
								/>
							</template>
							<template #description>
								<ConnectionEndpoint
									:host="displayHost(connection.host)"
									:port="connection.port"
									:protocol="filesOnly ? undefined : t('connectionTypes.' + connection.type)"
								/>
							</template>
							<template #title-end>
								<LoaderCircle
									v-if="isOpening(connection)"
									class="workspace-connection-spinner"
									:size="18"
									aria-hidden="true"
								/>
								<CircleAlert
									v-else-if="connectionWarning(connection)"
									class="workspace-connection-warning"
									:size="18"
									aria-hidden="true"
								/>
								<Zap v-else class="workspace-connection-ready" :size="18" aria-hidden="true" />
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

<style scoped>
	.connection-directory-toolbar {
		--ui-control-height: 36px;
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		gap: 8px;
		margin-bottom: 20px;
	}
	.connection-directory-search {
		min-width: 0;
	}
	.connection-directory-clear-search {
		--ui-button-height: 26px;
		--ui-button-padding-inline: 0px;
	}
	.connection-directory-actions {
		display: flex;
		align-items: center;
		gap: 6px;
	}
	.connection-directory-actions > :deep([data-ui='select']) {
		max-width: 180px;
	}
	.connection-directory-add {
		--ui-button-radius: 10px;
		--ui-button-background: color-mix(in srgb, var(--ui-primary) 10%, var(--ui-surface));
		--ui-button-background-image: none;
		--ui-button-border: color-mix(in srgb, var(--ui-primary) 22%, var(--ui-border-subtle, var(--ui-border)));
		--ui-button-hover-background: color-mix(in srgb, var(--ui-primary) 17%, var(--ui-surface));
		--ui-button-hover-border: color-mix(in srgb, var(--ui-primary) 37%, var(--ui-border));
		color: var(--ui-primary);
	}
	@container (max-width: 480px) {
		.connection-directory-actions > :deep([data-ui='select']) {
			max-width: 108px;
		}
	}
</style>
