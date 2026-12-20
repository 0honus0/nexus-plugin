import { mount } from '@vue/test-utils';
import { it, expect } from 'vitest';
import UiTabs from '../src/browser/components/UiTabs.vue';
it('selects panels, preserving inactive content only when stable height is requested', async () => {
	const wrapper = mount(UiTabs, {
		props: {
			options: [
				{ value: 'a', label: 'A' },
				{ value: 'b', label: 'B' },
			],
			defaultValue: 'a',
			label: 'Views',
			stableHeight: true,
		},
		slots: { a: 'First', b: 'Second' },
	});
	expect(wrapper.findAll('[role="tabpanel"]')).toHaveLength(2);
	await wrapper.findAll('[role="tab"]')[1]!.trigger('mousedown', { button: 0 });
	expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['b']);
	expect(wrapper.get('[data-ui-part="tabs-panel"][data-ui-active]').text()).toBe('Second');
	expect(wrapper.get('[data-ui-part="tabs-trigger"][data-ui-active]').text()).toBe('B');
	expect(wrapper.get('[data-ui-part="tabs-panels"]').attributes()).toHaveProperty('data-stable');
	expect(wrapper.get('[data-ui-part="tabs-panel"]:not([data-ui-active])').text()).toBe('First');
	wrapper.unmount();
});

it('accepts click-only activation and does not repeat a selection already handled on press', async () => {
	const wrapper = mount(UiTabs, {
		props: {
			label: 'Views',
			defaultValue: 'a',
			options: [
				{ value: 'a', label: 'A' },
				{ value: 'b', label: 'B' },
				{ value: 'c', label: 'C', disabled: true },
			],
		},
	});
	try {
		const [first, second, disabled] = wrapper.findAll('[role="tab"]');
		await second!.trigger('click');
		expect(second!.attributes('aria-selected')).toBe('true');
		await disabled!.trigger('click');
		await first!.trigger('click', { ctrlKey: true });
		await first!.trigger('mousedown', { button: 0 });
		await first!.trigger('click');
		expect(wrapper.emitted('update:modelValue')).toEqual([['b'], ['a']]);
	} finally {
		wrapper.unmount();
	}
});
