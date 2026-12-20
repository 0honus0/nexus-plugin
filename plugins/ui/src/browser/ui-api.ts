import type {} from 'nexus-terminal/browser';
import type UiCard from './components/UiCard.vue';
import type UiVirtualGrid from './components/UiVirtualGrid.vue';
import type UiTabs from './components/UiTabs.vue';
import type UiCombobox from './components/UiCombobox.vue';
import type { useInputScale } from './use-input-scale.mjs';
import type { usePinchZoom } from './use-pinch-zoom.mjs';

export type { UiCardProps, UiComboboxProps, UiComboboxOption, UiTab, UiTabsProps } from './component-types.js';

export type { InputScaleApi, InputScaleOptions } from './use-input-scale.mjs';

export interface CatalogFocus {
	retry(event: MouseEvent, read: () => Promise<unknown>): Promise<void>;
	rememberOpener(): void;
	onDialogCloseFocus(): void;
	afterDelete(read: () => Promise<unknown>): Promise<void>;
}

export interface CatalogUiApi {
	getUiCard(): typeof UiCard;
	getUiVirtualGrid(): typeof UiVirtualGrid;
	getUiCombobox(): typeof UiCombobox;
	getUiTabs(): typeof UiTabs;
	readonly useInputScale: typeof useInputScale;
	readonly usePinchZoom: typeof usePinchZoom;
	useCatalogFocus(signal: AbortSignal): CatalogFocus;
}

declare module 'nexus-terminal/browser' {
	interface PluginServicesApi {
		readonly '@nexus-terminal/ui': { readonly catalog: CatalogUiApi };
	}
}
