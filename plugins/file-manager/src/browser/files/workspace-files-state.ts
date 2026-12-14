import { inject, watch, ref, shallowReactive, shallowRef, type InjectionKey, type Ref, type ComputedRef } from 'vue';
import type { FileSessionInfo } from '../../shared/file-session-types.js';
import type { FileClipboard } from '../../shared/workspace-file-operation-types';
import { workspaceUuid } from '../workspace-uuid';

/** File intent is scoped to one Workspace window, never copied to the OS text clipboard. */
export class WorkspaceFilesState {
	readonly clipboard = shallowRef<FileClipboard>();
	readonly #revision = ref(0);
	readonly #sessionRevisions = shallowReactive(new Map<string, number>());
	readonly dispose: () => void;

	constructor(
		readonly sessions: Readonly<Ref<readonly FileSessionInfo[]>>,
		readonly connections: ComputedRef<
			readonly { id: string; name: string; type: string; updatedAt: number; tags?: readonly string[] }[]
		>,
	) {
		this.dispose = watch(sessions, (items) => {
			const ids = new Set(items.map(({ id }) => id));
			const source = this.clipboard.value?.sourceSessionId;
			if (source !== undefined && !ids.has(source)) this.clipboard.value = undefined;
			for (const id of this.#sessionRevisions.keys()) if (!ids.has(id)) this.#sessionRevisions.delete(id);
		});
	}

	dropClipboard(id: string) {
		if (this.clipboard.value?.sourceSessionId === id) this.clipboard.value = undefined;
	}

	directoryRevision(id: string): number {
		return this.#revision.value + (this.#sessionRevisions.get(id) ?? 0);
	}

	readonly changed = (sessionIds?: readonly string[]) => {
		if (!sessionIds) {
			this.#revision.value++;
			return;
		}
		const local = new Set(this.sessions.value.map(({ id }) => id));
		for (const id of sessionIds)
			if (local.has(id)) this.#sessionRevisions.set(id, (this.#sessionRevisions.get(id) ?? 0) + 1);
	};

	copy(sourceSessionId: string, paths: string[], operation: 'copy' | 'cut') {
		this.clipboard.value = { generation: workspaceUuid(), sourceSessionId, paths: [...paths], operation };
	}

	consumed(generation: string) {
		if (this.clipboard.value?.generation === generation && this.clipboard.value.operation === 'cut')
			this.clipboard.value = undefined;
	}
}

export const workspaceFilesStateKey: InjectionKey<WorkspaceFilesState> = Symbol('workspace-files');

export function useWorkspaceFilesState() {
	return inject(workspaceFilesStateKey)!;
}
