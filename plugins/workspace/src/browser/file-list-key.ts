import type { InjectionKey, Ref } from 'vue';
import type { FileManagerListComponent } from './file-manager-api';

export const fileListKey: InjectionKey<Readonly<Ref<FileManagerListComponent | undefined>>> =
	Symbol('workspace.fileList');
