<script setup lang="ts">
	import './connection-catalog.css';
	import { computed, ref } from 'vue';
	import { CircleAlert, FolderOpen, LoaderCircle, Plus, Search, Server, X, Zap } from '@lucide/vue';
	import { UiButton, UiCard, UiInput, UiLoadingTiles } from 'nexus-terminal/browser/ui';
	import type { Connection } from '@nexus-terminal/connections/connections-client-api';
	import type { ConnectionViewText } from './connection-view-types.js';
	import ConnectionEndpoint from './ConnectionEndpoint.vue';
	import ConnectionGroups from './ConnectionGroups.vue';
	import { groupConnections } from './group-connections.mjs';
	const props = defineProps<{
		connections: Connection[];
		connectionsAvailable: boolean;
		connectionsLoaded: boolean;
		connectionsReadFailed: boolean;
		connectionsStarting: boolean;
		offline: boolean;
		connecting: boolean;
		selected: string;
		filesOnly?: boolean;
		i18n: ConnectionViewText;
	}>();
	const emit = defineEmits<{
		connect: [id: string];
		cancel: [];
		create: [];
	}>();
	const { t, n } = props.i18n;
	const createLabel = computed(() => t(props.filesOnly ? 'quickConnect.title' : 'addConnection'));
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

	const displayHost = (host: string) => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host);

	const address = (connection: Connection) => `${displayHost(connection.host)}:${connection.port}`;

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
	<div class="workspace-home" :data-loading="(loadingConnections && !connections.length) || undefined">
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
					appearance="soft"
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
							:title="connection.name"
							:description="address(connection)"
							:action-label="cardLabel(connection)"
							:data-ui-tooltip="isOpening(connection) ? t('cancel') : connectionWarning(connection)"
							:disabled="!isOpening(connection) && (connecting || offline || !connectionsAvailable)"
							:aria-busy="isOpening(connection)"
							@select="isOpening(connection) ? emit('cancel') : emit('connect', connection.id)"
						>
							<template #icon>
								<component :is="filesOnly ? FolderOpen : Server" :size="16" aria-hidden="true" />
							</template>
							<template #description>
								<ConnectionEndpoint :host="displayHost(connection.host)" :port="connection.port" />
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
						:disabled="offline || !connectionsAvailable"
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
	.connection-directory-add {
		--ui-button-radius: 10px;
		--ui-button-background: color-mix(in srgb, var(--ui-primary) 10%, var(--ui-surface));
		--ui-button-background-image: none;
		--ui-button-border: color-mix(in srgb, var(--ui-primary) 22%, var(--ui-border-subtle, var(--ui-border)));
		--ui-button-hover-background: color-mix(in srgb, var(--ui-primary) 17%, var(--ui-surface));
		--ui-button-hover-border: color-mix(in srgb, var(--ui-primary) 37%, var(--ui-border));
		color: var(--ui-primary);
	}
</style>
