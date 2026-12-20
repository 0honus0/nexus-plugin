import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';

export async function verifyCredentialGrid(page, touch) {
	const url = '/api/plugins/' + encodeURIComponent('@nexus-terminal/credentials') + '/credentials';
	const path = '**' + url;
	const { revision } = await (await page.request.get(url)).json();
	const items = Array.from({ length: 1000 }, (_, i) => ({
		id: randomUUID(),
		name: 'Fixture ' + i,
		username: 'tester',
		type: i === 500 ? 'privateKey' : 'password',
		createdAt: 1,
		updatedAt: 1,
		hasPassphrase: false,
	}));

	const intercept = (route) => route.fulfill({ json: { items, revision } });

	await page.route(path, intercept);
	try {
		await page.reload();
		await page.getByRole('button', { name: 'Credentials', exact: true }).click();
		const app = page.locator('.credentials-app');
		const list = app.locator('.credentials-list');
		const cards = list.locator('article');

		const card = (i) => cards.filter({ has: page.getByText('Fixture ' + i, { exact: true }) });

		const search = app.getByLabel('Search name or username');
		const add = app.getByRole('button', { name: 'Add credential' });
		await expect(add.locator('svg')).toHaveCSS('width', '18px');
		await expect(card(1)).toBeInViewport();
		assert.ok((await cards.count()) < 60);
		assert.deepEqual(
			await app.locator('header > *').evaluateAll((nodes) => nodes.map((node) => node.offsetHeight)),
			[36, 36, 36],
		);
		if (touch) {
			const box = await add.boundingBox();
			await page.touchscreen.tap(box.x + box.width / 2, box.y - 3);
			const dialog = page.getByRole('dialog', { name: 'Add credential' });
			await expect(dialog).toBeVisible();
			await dialog.getByRole('button', { name: 'Cancel' }).click();
		}

		const end = () => list.evaluate((el) => (el.scrollTop = el.scrollHeight));

		const first = card(0).getByRole('button', { name: 'Delete · Fixture 0' });
		await first.focus();
		await end();
		await expect(card(999)).toBeInViewport();
		await expect(first).toBeFocused();
		await page.keyboard.press('Tab');
		await expect(card(1).locator('[data-ui-part="card-main"]')).toBeFocused();
		await expect(card(1)).toBeInViewport();

		await search.focus();
		await end();
		await expect(card(999)).toBeInViewport();
		await expect(card(0)).toHaveCount(0);
		if (!touch) {
			const height = () => list.evaluate((el) => el.scrollHeight);

			const focused = card(999).locator('[data-ui-part="card-main"]');
			await focused.focus();
			const wide = await height();
			await app.evaluate((el) => (el.style.width = '400px'));
			await expect.poll(height).toBeGreaterThan(wide * 1.9);
			await expect(card(999)).toBeInViewport();
			await expect(focused).toBeFocused();
			await app.evaluate((el) => el.style.removeProperty('width'));
			await expect.poll(height).toBe(wide);
			await expect(focused).toBeFocused();
			await expect(card(999)).toBeInViewport();
		}

		const edit = card(999).getByRole('button', { name: 'Edit · Fixture 999' });
		await edit.press('Enter');
		await page
			.getByRole('dialog', { name: 'Edit credential' })
			.getByRole('button', { name: 'Cancel' })
			.press('Enter');
		await expect(edit).toBeFocused();
		await search.fill('Fixture 777');
		await expect(cards).toHaveCount(1);
		await expect(card(777)).toBeInViewport();
		await search.fill('missing');
		await expect(cards).toHaveCount(0);
		await app.getByRole('button', { name: 'Reset filters' }).click();
		await expect(card(0)).toBeInViewport();
		await end();
		await expect(card(999)).toBeInViewport();
		await app.getByRole('button', { name: 'Key', exact: true }).click();
		await expect(cards).toHaveCount(1);
		await expect(card(500)).toBeInViewport();
	} finally {
		await page.unroute(path, intercept);
	}
}
