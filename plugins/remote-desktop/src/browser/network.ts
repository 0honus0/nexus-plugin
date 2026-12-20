import type { NetworkApi } from '@nexus-terminal/utils/network-api';
import { inject, type InjectionKey, type ShallowRef } from 'vue';

export const networkKey: InjectionKey<Readonly<ShallowRef<{ network: NetworkApi } | undefined>>> = Symbol('network');

export function useNetwork() {
	const network = inject(networkKey)?.value?.network;
	if (!network) throw new Error('DESKTOP_NETWORK_MISSING');
	return network;
}
