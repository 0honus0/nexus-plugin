import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { applicationButton } from '../../../scripts/browser-fixtures.mjs';

export async function verifyProxyPicker(page) {
	const path = '/api/plugins/' + encodeURIComponent('@nexus-terminal/credentials') + '/credentials';
	const name = 'Long proxy credential for regional deployment and failover routing';
	const response = await page.request.post(path, {
		data: { credential: { type: 'password', name, username: 'proxy-test', password: randomUUID() } },
	});
	await expect(response).toBeOK();
	const { id } = await response.json();
	const viewport = page.viewportSize();
	try {
		await page.setViewportSize({ width: 320, height: 568 });
		await page.goto('/');
		await applicationButton(page, 'Connections').click();
		await page.getByRole('button', { name: 'Add connection', exact: true }).click();
		const editor = page.getByRole('dialog', { name: 'Add connection' });
		await editor.getByRole('combobox', { name: 'Route type' }).click();
		await page.getByRole('option', { name: 'SOCKS5 proxy' }).click();
		const proxy = editor.getByRole('combobox', { name: 'Proxy authentication' });
		await proxy.click();
		await page.getByRole('option', { name: new RegExp(name) }).click();
		await expect(proxy).toContainText(name);
		const route = editor.getByRole('region', { name: 'Connection route' });
		const picker = route.getByRole('button', { name: 'Find or create a credential' });
		await expect(picker).toBeInViewport({ timeout: 3000 });
		await picker.click();
		await expect(page.getByRole('dialog', { name: 'Choose a credential' })).toBeVisible();
		console.log('Long proxy credential preserves the narrow-screen picker');
	} finally {
		await page.setViewportSize(viewport);
		await expect(await page.request.delete(path + '/' + id)).toBeOK();
	}
}

export async function verifyConnectionActions(page, duplicateCount) {
	await page.goto('/');
	await applicationButton(page, 'Connections').click();
	const cards = page.getByRole('article').filter({ hasText: 'Duplicate' });
	await expect(cards).toHaveCount(duplicateCount);
	const actions = cards.getByRole('button');
	await expect(actions.first()).toBeVisible();
	const names = await actions.evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')));
	for (const name of names) {
		expect(name).toBeTruthy();
		await expect(cards.getByRole('button', { name, exact: true })).toHaveCount(1, { timeout: 3000 });
	}
	console.log('Same-name connection actions can be distinguished by accessible name');
}
