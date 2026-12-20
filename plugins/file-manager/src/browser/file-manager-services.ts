import type { CatalogUiApi } from '@nexus-terminal/ui/ui-api';
import type { NetworkApi } from '@nexus-terminal/utils/network-api';
import { inject, type InjectionKey, type ShallowRef } from 'vue';

export interface FileManagerServices {
	readonly ui: CatalogUiApi;
	readonly network: NetworkApi;
}

export const fileManagerServicesKey: InjectionKey<Readonly<ShallowRef<FileManagerServices | undefined>>> =
	Symbol('file-manager-services');

export function useFileManagerServices(): FileManagerServices {
	const services = inject(fileManagerServicesKey)?.value;
	if (!services) throw new Error('FILE_MANAGER_SERVICES_MISSING');
	return services;
}
