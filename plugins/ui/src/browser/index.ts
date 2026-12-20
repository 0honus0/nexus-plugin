import type { PluginModuleApi } from 'nexus-terminal/browser';
import type { CatalogUiApi } from './ui-api.js';
import { useCatalogFocus } from './catalog-focus.js';
import UiCard from './components/UiCard.vue';
import UiVirtualGrid from './components/UiVirtualGrid.vue';
import UiCombobox from './components/UiCombobox.vue';
import UiTabs from './components/UiTabs.vue';
import { useInputScale } from './use-input-scale.mjs';
import { usePinchZoom } from './use-pinch-zoom.mjs';
import './catalog.css';

export const activate: PluginModuleApi['activate'] = (context) => {
	context.provide('catalog', {
		getUiCard: () => UiCard,

		getUiVirtualGrid: () => UiVirtualGrid,

		getUiCombobox: () => UiCombobox,

		getUiTabs: () => UiTabs,

		useCatalogFocus,
		useInputScale,
		usePinchZoom,
	} satisfies CatalogUiApi);
	context.self.readiness.set({ state: 'ready' });
};
