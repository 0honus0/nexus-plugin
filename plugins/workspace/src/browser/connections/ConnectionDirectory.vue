<script setup lang="ts">
	import { useWorkspaceServices } from '../workspace-services.js';

	import './connection-catalog.css';
	import { computed, ref } from 'vue';
	import { Activity, CircleAlert, LoaderCircle, Plus, Search, Server, X, Zap } from '@lucide/vue';
	import { UiButton, UiEmptyState, UiInput, UiLoadingTiles } from 'nexus-terminal/browser/ui';
	import type { Connection } from '@nexus-terminal/connections/connections-client-api';
	import type { WorkspaceI18n } from '../workspace-i18n.js';
	import ConnectionEndpoint from './ConnectionEndpoint.vue';
	const { ui, network } = useWorkspaceServices();
	const catalogScroll = ref<HTMLElement>();
	const UiVirtualGrid = ui.getUiVirtualGrid();
	const UiCard = ui.getUiCard();
	const props = defineProps<{
		connections: Connection[];
		connectionsAvailable: boolean;
		connectionsLoaded: boolean;
		connectionsReadFailed: boolean;
		connectionsStarting: boolean;
		offline: boolean;
		connecting: boolean;
		selected: string;

		i18n: WorkspaceI18n;
	}>();
	const emit = defineEmits<{
		connect: [id: string];
		test: [id: string];
		cancel: [];
		create: [];
	}>();
	const { t, n } = props.i18n;
	const createLabel = computed(() => t('addConnection'));
	const search = ref('');
	const searchField = ref<InstanceType<typeof UiInput>>();
	const query = computed(() => search.value.trim().toLocaleLowerCase());
	const loadingConnections = computed(
		() =>
			!props.offline &&
			!props.connectionsLoaded &&
			!props.connectionsReadFailed &&
			(props.connectionsAvailable || props.connectionsStarting),
	);

	function clearSearch() {
		search.value = '';
		searchField.value?.focus({ preventScroll: true });
	}

	const address = (connection: Connection) => network.formatEndpoint(connection);

	function connectionWarning({ credentialTarget }: Connection): string | undefined {
		if (credentialTarget) return t('noCredential');
	}

	function isOpening(connection: Connection): boolean {
		return props.connecting && props.selected === connection.id;
	}

	function cardLabel(connection: Connection): string {
		const label = `${connection.name} · ${address(connection)}`;
		if (isOpening(connection)) return `${t('cancel')} · ${label}`;
		const warning = connectionWarning(connection);
		return warning ? `${label} · ${warning}` : label;
	}

	const groups = computed(() => {
		const visible = props.connections.filter(
			(connection) =>
				!query.value ||
				isOpening(connection) ||
				[connection.name, address(connection), ...connection.tags].some((value) =>
					value.toLocaleLowerCase().includes(query.value),
				),
		);
		return network.groupByTags(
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
	<div
		ref="catalogScroll"
		class="workspace-home"
		:data-empty="(connectionsLoaded && !groups.size) || undefined"
		:data-loading="(loadingConnections && !connections.length) || undefined"
	>
		<div class="workspace-home-content">
			<header v-if="connections.length" class="connection-directory-toolbar">
				<div class="connection-directory-search">
					<UiInput
						ref="searchField"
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
				<UiButton
					class="connection-directory-add"
					tone="primary"
					appearance="tinted"
					icon-only
					:disabled="offline || !connectionsAvailable || connecting"
					:aria-label="createLabel"
					:title="createLabel"
					@click="emit('create')"
				>
					<Plus :size="18" aria-hidden="true" />
				</UiButton>
			</header>
			<slot name="suspended" />
			<div class="workspace-home-groups" :aria-busy="loadingConnections">
				<div v-if="!connectionsLoaded" class="workspace-home-empty">
					<p v-if="offline" role="status">{{ t('connectionsOffline') }}</p>
					<UiLoadingTiles
						v-else-if="loadingConnections"
						:label="t(connectionsAvailable ? 'loadingConnections' : 'restoringConnections')"
					/>
					<p v-else-if="!connectionsAvailable || connectionsReadFailed" role="status">
						{{ t('connectionsUnavailable') }}
					</p>
				</div>
				<UiVirtualGrid
					v-show="groups.size"
					:groups="groups"
					:scroll-element="catalogScroll"
					item-key="id"
					:min-width="272"
					:ungrouped="t('ungrouped')"
					:query="query"
					:format-count="n"
					:keep-open="openingGroups"
				>
					<template #item="{ item: connection }">
						<UiCard
							class="workspace-connection-card"
							:title="connection.name"
							:description="address(connection)"
							:action-label="cardLabel(connection)"
							:data-ui-tooltip="isOpening(connection) ? t('cancel') : connectionWarning(connection)"
							:disabled="!isOpening(connection) && (connecting || offline || !connectionsAvailable)"
							:aria-busy="isOpening(connection)"
							@select="isOpening(connection) ? emit('cancel') : emit('connect', connection.id)"
						>
							<template #icon>
								<component :is="Server" :size="16" aria-hidden="true" />
							</template>
							<template #description>
								<ConnectionEndpoint
									:host="network.formatHost(connection.host)"
									:port="connection.port"
								/>
							</template>
							<template #actions>
								<UiButton
									icon-only
									density="compact"
									appearance="ghost"
									:title="t('testConnection')"
									:aria-label="
										t('testConnection') + ' · ' + connection.name + ' · ' + address(connection)
									"
									:disabled="connecting || offline || !connectionsAvailable"
									@click="emit('test', connection.id)"
								>
									<Activity :size="18" aria-hidden="true" />
								</UiButton>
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
					</template>
				</UiVirtualGrid>
				<UiEmptyState
					v-if="connectionsLoaded && !connections.length"
					raised
					:icon="Server"
					:title="t('emptyConnections')"
					:description="t('emptyHint')"
				>
					<UiButton
						tone="primary"
						:disabled="offline || !connectionsAvailable"
						:title="createLabel"
						@click="emit('create')"
					>
						<template #leading><Plus :size="16" /></template>{{ createLabel }}
					</UiButton>
				</UiEmptyState>
				<UiEmptyState
					v-else-if="connectionsLoaded && !groups.size"
					:icon="Search"
					:title="t('noConnectionsMatch')"
				/>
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
		gap: 10px;
		margin-bottom: 18px;
	}
	.connection-directory-search {
		min-width: 0;
	}
	.connection-directory-search :deep([data-ui='input']) {
		--ui-control-radius: 999px;
		--ui-input-radius: 999px;
		background: light-dark(rgb(255 255 255 / 80%), rgb(32 29 46 / 74%));
		border-color: color-mix(in srgb, var(--ui-primary) 14%, var(--ui-border));
		box-shadow: 0 2px 10px -4px light-dark(rgb(15 23 42 / 10%), rgb(0 0 0 / 28%));
	}
	.connection-directory-clear-search {
		--ui-button-height: 26px;
		--ui-button-radius: 999px;
		--ui-button-padding-inline: 0px;
	}
	.connection-directory-add {
		--ui-button-radius: 999px;
	}
</style>
