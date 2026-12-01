import { computed, inject, onScopeDispose, provide, ref, type ComputedRef, type InjectionKey, type Ref } from 'vue';
import type { PluginContextApi, PluginWindowApi } from 'nexus-terminal/browser';
import {
	BackgroundSnapshotSchema,
	BackgroundSettingsSchema,
	defaultBackgroundSettings,
	type BackgroundSettings,
	type BackgroundPreset,
	type BackgroundSnapshot,
} from '../../shared/workspace-background-types';
import { terminalBackgroundPresets } from '../../shared/terminal-background-presets';
import { WorkspaceClient } from '../workspace-client';
import { OptimisticDocument } from '../optimistic-document';

export class WorkspaceBackground extends OptimisticDocument<BackgroundSnapshot> {
	readonly #client: WorkspaceClient;
	readonly report: WorkspaceClient['report'];
	readonly html = computed(() => {
		const {
			settings: { preset },
			presets,
		} = this.state.value;
		return (
			terminalBackgroundPresets.find(({ id }) => id === preset)?.html ??
			presets.find(({ id }) => id === preset)?.html ??
			''
		);
	});
	readonly imageUrl = computed(() => {
		const image = this.state.value.image;
		return image ? this.#client.url('appearance/image/' + image.id) : undefined;
	});
	readonly animated = computed(() => this.state.value.settings.animation);

	constructor(ctx: PluginContextApi) {
		const client = new WorkspaceClient(ctx, ctx.signal);
		super(
			{ settings: defaultBackgroundSettings, version: 0, image: null, presets: [] },
			{
				read: () => client.request('appearance', undefined, undefined, BackgroundSnapshotSchema),

				write: (value) =>
					client.request(
						'appearance/settings',
						'PATCH',
						{ version: value.version, value: value.settings },
						BackgroundSnapshotSchema,
					),

				isSame: (previous, next) => JSON.stringify(previous.settings) === JSON.stringify(next.settings),

				report: client.report,
				signal: ctx.signal,
				tasks: ctx.app.tasks,
			},
		);
		this.#client = client;
		this.report = client.report;
	}

	patch(value: Partial<BackgroundSettings>): Promise<boolean> {
		return this.change((snapshot) => ({
			...snapshot,
			settings: BackgroundSettingsSchema.parse({ ...snapshot.settings, ...value }),
		}));
	}

	savePreset(value: { name: string; html: string }, item?: BackgroundPreset): Promise<boolean> {
		return this.mutate(() =>
			this.#client.request(
				'appearance/presets' + (item ? '/' + item.id : ''),
				item ? 'PUT' : 'POST',
				{ version: item?.version ?? 0, value },
				BackgroundSnapshotSchema,
			),
		);
	}

	removePreset(item: BackgroundPreset): Promise<boolean> {
		return this.mutate(() =>
			this.#client.request(
				'appearance/presets/' + item.id + '?' + new URLSearchParams({ version: String(item.version) }),
				'DELETE',
				undefined,
				BackgroundSnapshotSchema,
			),
		);
	}

	readonly removeImage = () =>
		this.mutate(({ version }) =>
			this.#client.request(
				'appearance/image?' + new URLSearchParams({ version: String(version) }),
				'DELETE',
				undefined,
				BackgroundSnapshotSchema,
			),
		);

	upload(file: File): Promise<boolean> {
		return this.mutate(async ({ version }) => {
			const response = await this.#client.binary('appearance/image', {
				method: 'PUT',
				body: file,
				headers: { 'Content-Type': 'application/octet-stream', 'If-Match': String(version) },
			});
			return BackgroundSnapshotSchema.parse(await response.json());
		});
	}
}

export const workspaceBackgroundKey: InjectionKey<WorkspaceBackground> = Symbol('workspace-background');

export function useWorkspaceBackground() {
	return inject(workspaceBackgroundKey)!;
}

const backgroundViewKey: InjectionKey<{
	settings: ComputedRef<BackgroundSettings>;
	overlayPreview: Ref<number | undefined>;
	windowVisible: ComputedRef<boolean>;
}> = Symbol('workspace-background-view');

export function provideBackgroundView(view: PluginWindowApi, background: WorkspaceBackground): void {
	const overlayPreview = ref<number>();
	const settings = computed(() => ({
		...background.state.value.settings,
		overlay: overlayPreview.value ?? background.state.value.settings.overlay,
	}));
	const windowVisible = computed(() => view.state.value.mode !== 'minimized');
	provide(backgroundViewKey, { settings, overlayPreview, windowVisible });
	onScopeDispose(() => (overlayPreview.value = undefined));
	void background.refresh();
}

export function useBackgroundView() {
	return inject(backgroundViewKey)!;
}
