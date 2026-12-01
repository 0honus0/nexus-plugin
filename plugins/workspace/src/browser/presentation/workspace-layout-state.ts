import { shallowReactive, type InjectionKey } from 'vue';
import type { LayoutProfile } from '../../shared/layout-types.js';
import type { PluginContextApi } from 'nexus-terminal/browser';
import {
	WorkspaceLayoutResponseSchema,
	type WorkspaceLayout,
	type WorkspaceSessionPresentation,
} from '../../shared/workspace-layout-types';
import { WorkspaceClient } from '../workspace-client';

/** One layout per width profile, shared by all windows in this plugin generation. */
export class WorkspaceLayoutState {
	readonly values = shallowReactive(
		new Map<LayoutProfile, { value: WorkspaceLayout; owner?: symbol; structureRevision: number }>(),
	);
	readonly #ctx: PluginContextApi;
	readonly #client: WorkspaceClient;
	readonly #reads = new Map<LayoutProfile, Promise<void>>();
	readonly #loaded = new Set<LayoutProfile>();
	readonly #pending = new Map<LayoutProfile, WorkspaceLayout>();
	readonly #sessions = new Map<string, () => WorkspaceSessionPresentation>();
	#nextStructureRevision = 1;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#saving = Promise.resolve();

	constructor(ctx: PluginContextApi) {
		ctx.signal.throwIfAborted();
		this.#ctx = ctx;
		this.#client = new WorkspaceClient(ctx, ctx.signal);
		ctx.signal.addEventListener(
			'abort',
			() => {
				clearTimeout(this.#timer);
				this.#pending.clear();
				this.#sessions.clear();
			},
			{ once: true },
		);
	}

	async load(profile: LayoutProfile): Promise<void> {
		if (this.#ctx.signal.aborted || this.values.has(profile) || this.#loaded.has(profile)) return;
		let reading = this.#reads.get(profile);
		if (!reading) {
			reading = this.#fetch(profile).finally(() => this.#reads.delete(profile));
			this.#reads.set(profile, reading);
		}
		await reading;
	}

	async #fetch(profile: LayoutProfile): Promise<void> {
		try {
			const { layout } = await this.#client.request(
				'layouts/' + profile,
				undefined,
				undefined,
				WorkspaceLayoutResponseSchema,
			);
			if (this.#ctx.signal.aborted) return;
			this.#loaded.add(profile);
			if (layout && !this.values.has(profile))
				this.values.set(profile, { value: layout, structureRevision: this.#nextStructureRevision++ });
		} catch (cause) {
			this.#client.report(cause);
		}
	}

	update(profile: LayoutProfile, value: WorkspaceLayout, owner: symbol, structureChanged = true): void {
		if (this.#ctx.signal.aborted) return;
		const previous = this.values.get(profile);
		if (JSON.stringify(previous?.value) === JSON.stringify(value)) return;
		const structureRevision =
			structureChanged || !previous ? this.#nextStructureRevision++ : previous.structureRevision;
		this.#pending.set(profile, value);
		this.values.set(profile, { value, owner, structureRevision });
		if (this.#ctx.signal.aborted) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(this.saveInBackground, 350);
	}

	registerSession(id: string, snapshot: () => WorkspaceSessionPresentation): () => void {
		this.#ctx.signal.throwIfAborted();
		this.#sessions.set(id, snapshot);
		return () => {
			if (this.#sessions.get(id) === snapshot) this.#sessions.delete(id);
		};
	}

	readonly prepareSuspend = (id: string) => this.#sessions.get(id)?.();

	readonly saveInBackground = () => {
		if (!this.#ctx.signal.aborted && this.#pending.size)
			this.#ctx.app.tasks.background('save-workspace-layout', () => this.flush());
	};

	flush(): Promise<void> {
		clearTimeout(this.#timer);
		if (!this.#pending.size || this.#ctx.signal.aborted) return this.#saving;
		const batch = [...this.#pending];
		this.#pending.clear();
		this.#saving = this.#saving.then(async () => {
			for (const [profile, value] of batch) {
				if (this.#ctx.signal.aborted) return;
				try {
					await this.#client.request('layouts/' + profile, 'PUT', value);
				} catch (cause) {
					this.#client.report(cause);
					if (!this.#ctx.signal.aborted) await this.#recover(profile, value);
				}
			}
		});
		return this.#saving;
	}

	async #recover(profile: LayoutProfile, value: WorkspaceLayout): Promise<void> {
		// A lost response may conceal a committed write. Read it back without replaying it.
		try {
			const { layout } = await this.#client.request(
				'layouts/' + profile,
				undefined,
				undefined,
				WorkspaceLayoutResponseSchema,
			);
			if (this.#ctx.signal.aborted || this.values.get(profile)?.value !== value) return;
			this.#loaded.add(profile);
			if (layout) this.values.set(profile, { value: layout, structureRevision: this.#nextStructureRevision++ });
			else this.values.delete(profile);
		} catch (cause) {
			if (this.#ctx.signal.aborted) return;
			this.#client.report(cause);
			if (this.values.get(profile)?.value === value) {
				this.#loaded.delete(profile);
				this.values.delete(profile);
			}
		}
	}
}

export const workspaceLayoutStateKey: InjectionKey<WorkspaceLayoutState> = Symbol('workspace-layouts');
