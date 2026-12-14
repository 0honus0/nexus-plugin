import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';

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
		await page.getByRole('button', { name: 'Connections', exact: true }).click();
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
		await expect(picker).toBeInViewport({ ratio: 1, timeout: 2000 });
		await picker.click();
		await expect(page.getByRole('dialog', { name: 'Choose a credential' })).toBeVisible();
		console.log('Long proxy credential preserves the narrow-screen picker');
	} finally {
		await page.setViewportSize(viewport);
		await expect(await page.request.delete(path + '/' + id)).toBeOK();
	}
}

export async function verifyConnectionActions(page, { host, username }, ports) {
	await page.goto('/');
	await page.getByRole('button', { name: 'Connections', exact: true }).click();
	for (const port of ports) {
		const label = 'Duplicate · ' + username + '@' + host + ':' + port;
		for (const action of ['Edit connection', 'Test connection', 'Duplicate', 'Delete']) {
			const name = action + ' · ' + label + (action === 'Edit connection' ? ' · SSH' : '');
			await expect(page.getByRole('button', { name, exact: true })).toBeVisible({ timeout: 3000 });
		}
	}
	await expect(page.getByRole('button', { name: 'Edit connection · Without key · SSH', exact: true })).toBeVisible();
	console.log('Same-name connection manager actions include their displayed addresses');
}
