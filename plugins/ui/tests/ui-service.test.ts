import { mount } from '@vue/test-utils';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref, useTemplateRef } from 'vue';
import { activate } from '../src/browser/index.js';
import type { CatalogUiApi } from '../src/browser/ui-api.js';

it('provides components and view-scoped gestures across reactivation', async () => {
	const value = ref(10);

	for (let round = 0; round < 2; round++) {
		const lifetime = new AbortController();
		const ready = vi.fn();
		const provide = vi.fn<(name: string, ui: CatalogUiApi) => void>();
		await activate({
			signal: lifetime.signal,
			provide,
			self: { readiness: { set: ready } },
		} as unknown as PluginContextApi);
		expect(ready).toHaveBeenCalledWith({ state: 'ready' });
		expect(provide).toHaveBeenCalledOnce();
		const [service, ui] = provide.mock.calls[0]!;
		expect(service).toBe('catalog');
		const view = mount(
			defineComponent({
				setup() {
					const UiCard = ui.getUiCard();
					const UiVirtualGrid = ui.getUiVirtualGrid();
					const UiCombobox = ui.getUiCombobox();
					const UiTabs = ui.getUiTabs();
					const target = useTemplateRef<HTMLElement>('surface');
					const scale = ui.useInputScale({ target, value, min: 8, max: 20 });
					ui.usePinchZoom(target, scale.beginPinch, scale.pinch);
					ui.useCatalogFocus(lifetime.signal);
					return () =>
						h('div', { ref: 'surface' }, [
							h(UiCard, { title: 'Server' }),
							h(
								UiVirtualGrid,
								{
									scrollElement: target.value,
									items: [],

									itemKey: () => 0,

									minWidth: 200,
								},
								{ item: () => null },
							),
							h(UiCombobox, { label: 'Search', options: [] }),
							h(UiTabs, { label: 'Views', options: [{ value: 'a', label: 'A' }], defaultValue: 'a' }),
						]);
				},
			}),
		);
		await nextTick();
		const surface = view.element;

		const wheel = () =>
			surface.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -72, cancelable: true }));

		const pinch = (second: Element) => {
			const touches = [surface, second].map((target, clientX) => ({ clientX, clientY: 0, target }));
			return surface.dispatchEvent(Object.assign(new Event('touchstart', { cancelable: true }), { touches }));
		};

		try {
			expect(view.find('[data-ui="virtual-grid"]').exists()).toBe(true);
			expect(view.get('[data-ui="card"]').text()).toBe('Server');
			expect(view.get('[role="combobox"]').attributes('aria-label')).toBe('Search');
			expect(view.get('[role="tab"]').text()).toBe('A');
			expect(pinch(document.body)).toBe(true);
			expect(pinch(view.get('[data-ui="card"]').element)).toBe(false);
			expect(wheel()).toBe(false);
			expect(value.value).toBe(11 + round);
		} finally {
			view.unmount();
			lifetime.abort();
		}
		expect(wheel()).toBe(true);
		expect(pinch(surface)).toBe(true);
	}
});
