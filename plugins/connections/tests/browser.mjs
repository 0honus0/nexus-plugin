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
	const created = [id];
	const viewport = page.viewportSize();
	try {
		await page.setViewportSize({ width: 320, height: 568 });
		await page.goto('/');
		await applicationButton(page, 'Connections').click();
		await page.getByRole('button', { name: 'Add connection', exact: true }).click();
		const editor = page.getByRole('dialog', { name: 'Add connection' });
		const route = editor.getByRole('region', { name: 'Connection route' });
		const mode = route.getByRole('combobox', { name: 'Connection route' });
		const notes = editor.getByRole('textbox', { name: 'Notes' });
		await expect(mode).toBeVisible();
		expect(await mode.evaluate((element) => element.clientWidth)).toBe(
			await notes.evaluate((element) => element.clientWidth),
		);
		const tags = editor.getByRole('combobox', { name: 'Tags', exact: true });
		const field = editor.locator('[data-ui-part="combobox-field"]');

		const metrics = (element) => {
			const { height, borderRadius, backgroundColor, borderColor } = getComputedStyle(element);
			return { height, borderRadius, backgroundColor, borderColor };
		};

		await expect(field).toBeVisible();
		expect(await field.evaluate(metrics)).toEqual(await mode.evaluate(metrics));
		for (const name of ['Alpha', 'Beta']) {
			await tags.fill(name);
			await editor.getByRole('option', { name: 'Create “' + name + '”', exact: true }).click();
			await expect(tags).toHaveValue('');
			await expect(
				editor.getByRole('button', { name: 'Remove “' + name + '” from this connection' }),
			).toBeVisible();
		}
		await tags.fill('alpha');
		await expect(editor.getByRole('option', { name: 'Alpha', exact: true })).toBeVisible();
		await expect(editor.getByRole('option')).toHaveCount(1);
		const menu = editor.locator('[data-ui-part="combobox-menu"]');
		await expect(menu).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
		await expect(menu).toHaveCSS('box-sizing', 'border-box');
		await tags.press('Escape');
		await expect(tags).toHaveAttribute('aria-expanded', 'false');
		await expect(tags).toHaveValue('');
		await expect(editor).toBeVisible();
		console.log('Tag picker matches route styling, filters, adds multiple tags and dismisses independently');
		const target = editor.getByRole('combobox', { name: 'Credential', exact: true });

		const select = async (control, name) => {
			await control.click();
			await page.getByRole('option', { name, exact: true }).click();
		};

		const verifyFocus = async (control) => {
			await expect(control).toBeFocused();
			const clearance = await control.evaluate((el) => {
				const viewport = el.closest('[data-ui-scroll-viewport]');
				const frame = viewport.getBoundingClientRect();
				const bounds = el.getBoundingClientRect();
				return Math.min(bounds.left - frame.left, frame.right - bounds.right);
			});
			expect(clearance).toBeGreaterThanOrEqual(4);
			expect(await control.evaluate((el) => el.clientWidth)).toBe(await mode.evaluate((el) => el.clientWidth));
		};

		await expect(editor.getByRole('button', { name: 'Find or create a credential' })).toHaveCount(0);
		await select(target, new RegExp(name));
		await expect(target).toContainText(name);
		await verifyFocus(target);
		await editor.getByRole('button', { name: 'New credential', exact: true }).click();
		const username = editor.getByRole('textbox', { name: 'Username', exact: true });
		await username.fill('draft-user');
		await editor.getByRole('button', { name: 'Use existing' }).click();
		await expect(target).toContainText(name);
		await editor.getByRole('button', { name: 'New credential', exact: true }).click();
		await expect(username).toHaveValue('draft-user');
		await editor.getByRole('button', { name: 'Use existing' }).click();
		await select(mode, 'SOCKS5 proxy');
		await verifyFocus(mode);
		const proxy = route.getByRole('combobox', { name: 'Proxy authentication' });
		await select(proxy, new RegExp(name));
		await verifyFocus(proxy);
		const create = page.getByRole('dialog', { name: 'Add credential', exact: true });

		const verifyCreate = async (control, credentialName) => {
			await select(control, 'New credential');
			await expect(create).toBeVisible();
			await expect(page.getByRole('dialog', { name: 'Choose a credential', includeHidden: true })).toHaveCount(0);
			await create.getByRole('button', { name: 'Cancel', exact: true }).click();
			await expect(control).toContainText(name);
			await select(control, 'New credential');
			await create.getByRole('textbox', { name: 'Name', exact: true }).fill(credentialName);
			await create.getByRole('textbox', { name: 'Username', exact: true }).fill('test-user');
			await create.getByLabel('Password', { exact: true }).fill(randomUUID());
			const saved = page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === 'POST');
			await create.getByRole('button', { name: 'Save', exact: true }).click();
			const result = await saved;
			expect(result.ok()).toBe(true);
			created.push((await result.json()).id);
			await expect(control).toContainText(credentialName);
			// A different window can delete an uncommitted credential.
			await expect(await page.request.delete(path + '/' + created.at(-1))).toBeOK();
			created.pop();
			await expect(control).toHaveAttribute('aria-invalid', 'true');
			await expect(control).toContainText('The linked credential no longer exists.');
		};

		await verifyCreate(proxy, 'Proxy fixture');
		await expect(target).toContainText(name);
		await select(proxy, 'No authentication');
		await expect(proxy).toContainText('No authentication');
		await select(editor.getByRole('combobox', { name: 'Connection type' }), 'VNC');
		await verifyCreate(target, 'VNC fixture');
		await select(target, 'Not linked');
		await expect(target).toContainText('Not linked');
		console.log(
			'Full-width credential selects, focus clearance, inline drafts and password creation and cancellation verified at 320px',
		);
	} finally {
		await page.setViewportSize(viewport);
		for (const item of created) await expect(await page.request.delete(path + '/' + item)).toBeOK();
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
