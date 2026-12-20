import type { CatalogUiApi } from '@nexus-terminal/ui/ui-api';
import type { NetworkApi } from '@nexus-terminal/utils/network-api';
import { inject, type InjectionKey, type ShallowRef } from 'vue';

export interface WorkspaceServices {
	readonly ui: CatalogUiApi;
	readonly network: NetworkApi;
}

export const workspaceServicesKey: InjectionKey<Readonly<ShallowRef<WorkspaceServices | undefined>>> =
	Symbol('workspace-services');

export function useWorkspaceServices(): WorkspaceServices {
	const services = inject(workspaceServicesKey)?.value;
	if (!services) throw new Error('WORKSPACE_SERVICES_MISSING');
	return services;
}
