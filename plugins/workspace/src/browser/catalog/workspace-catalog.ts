import { computed, inject, onScopeDispose, provide, ref, type ComputedRef, type InjectionKey, type Ref } from 'vue';
import type { PluginContextApi } from 'nexus-terminal/browser';
import {
	WorkspaceCatalogSchema,
	type WorkspaceCatalog as CatalogSnapshot,
	WorkspacePreferencesSchema,
	createDefaultWorkspacePreferences,
	type CatalogResource,
} from '../../shared/workspace-catalog-types';
import { WorkspaceClient } from '../workspace-client';
import type { TerminalDisplay } from '../../shared/workspace-terminal-types';
import { terminalThemePresets } from '../../shared/terminal-theme-presets';
import { resolveTerminalColors } from '../appearance/terminal-colors';
import { mergeTerminalDisplay, type TerminalDisplayPatch } from '../appearance/terminal-display';
import { OptimisticDocument } from '../optimistic-document';

type PreferencesPatch = Partial<Omit<CatalogSnapshot['preferences'], 'version' | 'display'>> & {
	display?: TerminalDisplayPatch;
};

/** Persisted settings and edits belong to the plugin activation. */
export class WorkspaceCatalog extends OptimisticDocument<CatalogSnapshot> {
	readonly #client: WorkspaceClient;
	readonly report: WorkspaceClient['report'];
	readonly colors = computed(() =>
		resolveTerminalColors(
			[...terminalThemePresets, ...this.state.value.themes].find(
				(theme) => theme.id === this.state.value.preferences.theme,
			)?.colors,
		),
	);

	constructor(ctx: PluginContextApi) {
		const client = new WorkspaceClient(ctx, ctx.signal);
		super(
			{
				favorites: [],
				commands: [],
				themes: [],
				preferences: { ...createDefaultWorkspacePreferences(), version: 0 },
			},
			{
				read: () => client.request('catalog', undefined, undefined, WorkspaceCatalogSchema),

				write: (value) =>
					client.request('catalog/preferences', 'PUT', value.preferences, WorkspaceCatalogSchema),

				isSame: (previous, next) => JSON.stringify(previous.preferences) === JSON.stringify(next.preferences),

				report: client.report,
				signal: ctx.signal,
				tasks: ctx.app.tasks,
			},
		);
		this.#client = client;
		this.report = client.report;
	}

	save(kind: CatalogResource, value: unknown, item?: { id: string; version: number }): Promise<boolean> {
		return this.#mutate(kind + (item ? '/' + item.id : ''), item ? 'PUT' : 'POST', {
			version: item?.version ?? 0,
			value,
		});
	}

	remove(kind: CatalogResource, item: { id: string; version: number }): Promise<boolean> {
		return this.#mutate(
			kind + '/' + item.id + '?' + new URLSearchParams({ version: String(item.version) }),
			'DELETE',
		);
	}

	preferences(patch: PreferencesPatch): Promise<boolean> {
		return this.change((snapshot) => {
			const { version, ...previous } = snapshot.preferences;
			return {
				...snapshot,
				preferences: {
					...WorkspacePreferencesSchema.parse({
						...previous,
						...patch,
						display: mergeTerminalDisplay(previous.display, patch.display ?? {}),
					}),
					version,
				},
			};
		});
	}

	theme(id: string | null): Promise<boolean> {
		return this.preferences({ theme: id });
	}

	used(id: string): Promise<boolean> {
		return this.#mutate('commands/' + id + '/use', 'POST');
	}

	useFavorite(id: string): Promise<boolean> {
		return this.#mutate('favorites/' + id + '/use', 'POST');
	}

	#mutate(path: string, method: string, data?: unknown): Promise<boolean> {
		return this.mutate(() => this.#client.request('catalog/' + path, method, data, WorkspaceCatalogSchema));
	}
}

export const workspaceCatalogKey: InjectionKey<WorkspaceCatalog> = Symbol('workspace-catalog');

export function useWorkspaceCatalog() {
	return inject(workspaceCatalogKey)!;
}

const displayKey: InjectionKey<{
	display: ComputedRef<TerminalDisplay>;
	displayPreview: Ref<TerminalDisplay | undefined>;
}> = Symbol('workspace-display');

export function provideWorkspaceDisplay(): void {
	const catalog = useWorkspaceCatalog();
	const displayPreview = ref<TerminalDisplay>();
	const display = computed(() => displayPreview.value ?? catalog.state.value.preferences.display);
	provide(displayKey, { display, displayPreview });
	onScopeDispose(() => (displayPreview.value = undefined));
	void catalog.refresh();
}

export function useWorkspaceDisplay() {
	return inject(displayKey)!;
}
