import { expect } from '@playwright/test';

// The desktop can show a cached launcher while it loads the application.
// Only a ready button can open the application on the first click or tap.
export function applicationButton(page, name) {
	return page.getByRole('button', { name, exact: true }).and(page.locator(':not([aria-busy="true"])')).first();
}

export async function expectWindowBackground(content) {
	const coveringLayers = await content.evaluate((element) => {
		const frame = element.closest('[data-ui-page-background="window"]');
		if (!frame) throw new Error('Missing window background');
		const layers = [];
		for (let node = element; node !== frame; node = node.parentElement) {
			const style = getComputedStyle(node);
			if (style.backgroundImage !== 'none' || style.backgroundColor !== 'rgba(0, 0, 0, 0)') {
				layers.push(node.className);
			}
		}
		return layers;
	});
	expect(coveringLayers).toEqual([]);
}

export async function expectRaisedEmptyState(empty) {
	await expect
		.poll(() =>
			empty.evaluate((el) => {
				const frame = el.closest('[data-ui-page-background="window"]').getBoundingClientRect();
				const icon = el.querySelector('[data-ui-part="empty-state-icon"]').getBoundingClientRect();
				const buttons = [...el.querySelectorAll('button')];
				const bottom = Math.max(...buttons.map((button) => button.getBoundingClientRect().bottom));
				return Math.abs((icon.top + bottom - frame.top - frame.bottom) / 2 + 16);
			}),
		)
		.toBeLessThanOrEqual(1);
}
