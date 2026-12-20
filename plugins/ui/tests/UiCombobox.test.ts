import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import UiCombobox from '../src/browser/components/UiCombobox.vue';

const options = [
	{ value: 'one', label: 'First' },
	{ value: 'two', label: 'Second' },
	{ value: 'three', label: 'Third', disabled: true },
];

beforeEach(() => {
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}

			unobserve() {}

			disconnect() {}
		},
	);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it('filters labels, returns the option value and closes after a single selection', async () => {
	const wrapper = mount(UiCombobox, {
		attachTo: document.body,
		props: { label: 'Example', modelValue: 'one', options },
	});
	try {
		const input = wrapper.get('input');
		await nextTick();
		expect(input.element.value).toBe('First');
		await input.setValue('SECOND');
		await nextTick();
		const choices = document.querySelectorAll<HTMLElement>('[role=option]');
		expect(choices).toHaveLength(1);
		expect(choices[0]!.textContent).toContain('Second');
		choices[0]!.click();
		await nextTick();
		expect(wrapper.emitted('update:modelValue')).toEqual([['two']]);
		expect(input.attributes('aria-expanded')).toBe('false');
	} finally {
		wrapper.unmount();
	}
});

it('keeps a controlled draft and its popup in the owning dialog, releasing it on unmount', async () => {
	const dialog = document.createElement('div');
	dialog.setAttribute('role', 'dialog');
	document.body.append(dialog);
	const wrapper = mount(UiCombobox, {
		attachTo: dialog,
		props: { label: 'Search', query: 'draft', modelValue: 'one', preserveQuery: true, manualFilter: true, options },
	});
	try {
		const input = wrapper.get('input');
		expect(input.element.value).toBe('draft');
		await input.trigger('click');
		await nextTick();
		expect(dialog.querySelectorAll('[role=option]')).toHaveLength(3);
		dialog.querySelectorAll<HTMLElement>('[role=option]')[2]!.click();
		expect(wrapper.emitted('update:modelValue')).toBeUndefined();
		await input.trigger('keydown', { key: 'Escape' });
		expect(input.element.value).toBe('draft');
		expect(input.attributes('aria-expanded')).toBe('false');
		await input.trigger('click');
		await nextTick();
		expect(dialog.querySelector('[role=option]')).toBeTruthy();
	} finally {
		wrapper.unmount();
		dialog.remove();
	}
	expect(dialog.querySelector('[role=option]')).toBeNull();
});
