import type { InjectionKey } from 'vue';

// Only standalone file windows provide their session navigation to panels.
export const fileNavigationKey: InjectionKey<{
	retry(ownerId: string): void;
}> = Symbol('fileNavigation');
