import { inject, shallowRef, type InjectionKey, type ShallowRef } from 'vue';
import type { FileManagerWindowApi } from '@nexus-terminal/file-manager/file-manager-api';

export const workspaceFileWindowKey: InjectionKey<ShallowRef<FileManagerWindowApi | undefined>> =
	Symbol('workspace-file-window');

export function useWorkspaceFileWindow() {
	return inject(workspaceFileWindowKey, () => shallowRef<FileManagerWindowApi>(), true);
}
