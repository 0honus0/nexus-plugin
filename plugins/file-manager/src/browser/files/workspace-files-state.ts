import { inject, watch, ref, shallowRef, type InjectionKey, type Ref, type ComputedRef } from 'vue';
import type { FileSessionInfo } from '../../shared/file-session-types.js';
import type { FileClipboard } from '../../shared/workspace-file-operation-types';
import { workspaceUuid } from '../workspace-uuid';

/** File intent is scoped to one Workspace window, never copied to the OS text clipboard. */
export class WorkspaceFilesState {
	readonly clipboard = shallowRef<FileClipboard>();
	readonly revision = ref(0);
	readonly dispose: () => void;

	constructor(
		readonly sessions: Readonly<Ref<readonly FileSessionInfo[]>>,
		readonly connections: ComputedRef<
			readonly { id: string; name: string; type: string; tags?: readonly string[] }[]
		>,
	) {
		this.dispose = watch(sessions, (items) => {
			const source = this.clipboard.value?.sourceSessionId;
			if (source !== undefined && !items.some((session) => session.id === source))
				this.clipboard.value = undefined;
		});
	}

	dropClipboard(id: string) {
		if (this.clipboard.value?.sourceSessionId === id) this.clipboard.value = undefined;
	}

	readonly changed = () => {
		this.revision.value++;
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
