import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { collectBrowserErrors, expectFormFields } from '../../test/tests/browser-checks.js';
import { pluginFixture, startHost } from '../../test/tests/host.js';
import { CredentialSchema, CredentialsSnapshotSchema } from '../src/shared/credentials-types.js';

const pluginId = '@nexus-terminal/credentials';
const path = '/api/plugins/' + encodeURIComponent(pluginId) + '/credentials';

test(
	'packaged Credentials validates keys, preserves secrets on edits, and exposes summaries only',
	{ timeout: 60000 },
	async () => {
		await using resources = new AsyncDisposableStack();
		const host = await startHost(resources, pluginId, [
			pluginFixture(new URL('../../ssh/', import.meta.url), '@nexus-terminal/ssh'),
			pluginFixture(new URL('../', import.meta.url), pluginId),
		]);
		const secret = 'test-password-never-returned';
		const password = CredentialSchema.parse(
			await host.json(
				path,
				{
					credential: { name: 'Password fixture', username: 'owner', type: 'password', password: secret },
				},
				'POST',
				201,
			),
		);
		const renamed = CredentialSchema.parse(
			await host.json(
				path + '/' + password.id,
				{
					patch: { name: 'Renamed fixture' },
				},
				'PATCH',
			),
		);
		assert.equal(renamed.name, 'Renamed fixture');

		const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
		const privateKey = pair.privateKey.export({
			type: 'pkcs8',
			format: 'pem',
			cipher: 'aes-256-cbc',
			passphrase: 'fixture',
		});
		const invalid = await host.json(
			path,
			{
				credential: {
					name: 'Invalid key',
					username: 'owner',
					type: 'privateKey',
					privateKey,
					passphrase: 'wrong',
				},
			},
			'POST',
			400,
		);
		assert.equal((invalid as { code: string }).code, 'CREDENTIALS_KEY_INVALID');
		const key = CredentialSchema.parse(
			await host.json(
				path,
				{
					credential: {
						name: 'SSH key fixture',
						username: 'owner',
						type: 'privateKey',
						privateKey,
						passphrase: 'fixture',
					},
				},
				'POST',
				201,
			),
		);
		assert.equal(key.hasPassphrase, true);
		const result = CredentialsSnapshotSchema.parse(await host.json(path));
		assert.equal(result.items.length, 2);
		assert.doesNotMatch(JSON.stringify(result), /test-password-never-returned|BEGIN ENCRYPTED PRIVATE KEY/u);
		assert.equal((await host.request(path + '/' + key.id + '/material')).status, 404);

		const browser = await chromium.launch();
		resources.defer(() => browser.close());
		const page = await browser.newPage({ locale: 'en-US', reducedMotion: 'reduce' });
		const browserErrors = collectBrowserErrors(page);
		let catalogRequests = 0;
		let catalogAvailable = false;
		await page.route('**' + path, async (route) => {
			if (route.request().method() === 'GET') {
				catalogRequests++;
				if (!catalogAvailable) {
					await route.fulfill({ status: 503, json: { code: 'CREDENTIALS_OPERATION_FAILED' } });
					return;
				}
			}
			await route.continue();
		});
		await page.goto(host.origin);
		await page.getByRole('textbox', { name: 'Username' }).fill('owner');
		await page.locator('input[type=password]').fill('sdk-fixture-password');
		await page.getByRole('button', { name: 'Sign in', exact: true }).click();
		const tile = page.locator('[data-tile="@nexus-terminal/credentials:applications:main"]');
		const launch = tile.getByRole('button', { name: 'Credentials', exact: true });
		await expect(launch).toBeVisible();
		assert.equal(catalogRequests, 0);
		await launch.press('Enter');
		const app = page.getByRole('region', { name: 'Credentials', exact: true });
		const toast = page.locator('[data-ui=toast]');
		await expect(toast.getByText('Could not load credentials.')).toBeVisible();
		const initialRequests = catalogRequests;
		catalogAvailable = true;
		await toast.getByRole('button', { name: 'Retry', exact: true }).click();
		await expect(app.getByText('Renamed fixture')).toBeVisible();
		assert.ok(catalogRequests > initialRequests);
		await expect(app.getByText('SSH key fixture')).toBeVisible();
		for (const [name, type, icon] of [
			['Renamed fixture', 'Password', 'lock-keyhole'],
			['SSH key fixture', 'Private key', 'key-round'],
		]) {
			const card = app.locator('.credentials-card').filter({ hasText: name });
			const edit = card.getByRole('button', { name: `Edit credential · ${name} · ${type}`, exact: true });
			await expect(card.locator(`.ui-card__icon svg.lucide-${icon}`)).toBeVisible();
			await expect(card.getByText(type, { exact: true })).toHaveCount(0);
			await expect(card.getByRole('button', { name: 'Delete · ' + name, exact: true })).toBeVisible();
			await expect(card.locator('dt')).toHaveText(['Username:', 'Updated:']);
			await expect(card.locator('.credentials-card__username')).toHaveText('owner');
			await expect(card.locator('.credentials-card__updated')).toHaveText(/^\d{2}\/\d{2}\/\d{4}$/u);
			await expect(card.locator('.credentials-card__meta')).toHaveCSS('display', 'grid');
			const color = await card
				.locator('dt')
				.first()
				.evaluate((label) => getComputedStyle(label).color);
			await expect(card.locator('.credentials-card__username')).toHaveCSS('color', color);
			await expect(card.locator('.credentials-card__updated')).toHaveCSS('color', color);
			await edit.click();
			const editor = page.getByRole('dialog', { name: 'Edit credential', exact: true });
			await expect(editor.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(name);
			await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
		}

		const iconColor = (kind: string) =>
			app
				.locator(`.credentials-card[data-type="${kind}"] .ui-card__icon`)
				.first()
				.evaluate((icon) => getComputedStyle(icon).color);

		expect(await iconColor('password')).not.toBe(await iconColor('privateKey'));
		await expect(app.getByRole('button', { name: 'Refresh credentials', exact: true })).toHaveCount(0);

		const addCredential = app.getByRole('button', { name: 'Add credential', exact: true });
		await expect(addCredential).toHaveText('');
		await addCredential.click();
		const dialog = page.getByRole('dialog', { name: 'Add credential' });
		await expectFormFields(dialog);
		const nameInput = dialog.getByRole('textbox', { name: 'Name', exact: true });
		const usernameInput = dialog.getByRole('textbox', { name: 'Username', exact: true });
		const nameBounds = (await nameInput.boundingBox())!;
		const usernameBounds = (await usernameInput.boundingBox())!;
		assert.equal(nameBounds.x, usernameBounds.x);
		assert.equal(nameBounds.width, usernameBounds.width);
		assert.ok(usernameBounds.y >= nameBounds.y + nameBounds.height);
		const cancelBounds = (await dialog.getByRole('button', { name: 'Cancel', exact: true }).boundingBox())!;
		const saveBounds = (await dialog.getByRole('button', { name: 'Save', exact: true }).boundingBox())!;
		assert.ok(Math.abs(cancelBounds.width - saveBounds.width) <= 1);
		assert.equal(cancelBounds.y, saveBounds.y);
		await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Browser credential');
		await dialog.getByRole('textbox', { name: 'Username', exact: true }).fill('browser-user');
		await dialog.locator('input[type=password]').fill('browser-fixture-password');
		await dialog.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(app.getByText('Browser credential')).toBeVisible();
		await expect(page.locator('[data-ui="toast"]').getByText('Credential saved.')).toBeVisible();
		await app.getByText('Browser credential', { exact: true }).click();
		const edit = page.getByRole('dialog', { name: 'Edit credential', exact: true });
		await expect(edit.locator('input[type=password]')).toHaveValue('');
		await edit.getByRole('textbox', { name: 'Name', exact: true }).fill('Edited browser credential');
		await edit.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(app.getByText('Edited browser credential', { exact: true })).toBeVisible();
		const search = app.getByRole('textbox', { name: 'Search name or username', exact: true });
		await search.fill('browser-user');
		await expect(app.locator('.credentials-card')).toHaveCount(1);
		const filters = app.getByRole('group', { name: 'Authentication', exact: true });
		const keyFilter = filters.getByRole('button', { name: 'Key', exact: true });
		await keyFilter.click();
		await expect(keyFilter).toHaveAttribute('aria-pressed', 'true');
		await expect(app.getByText('No matching credentials', { exact: true })).toBeVisible();
		await filters.getByRole('button', { name: 'All', exact: true }).click();
		await search.clear();
		await expect(app.getByText('Edited browser credential', { exact: true })).toBeVisible();

		await app.getByRole('button', { name: 'Add credential', exact: true }).click();
		await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Invalid browser key');
		await dialog.getByRole('textbox', { name: 'Username', exact: true }).fill('browser-user');
		await dialog.getByRole('radio', { name: 'Private key', exact: true }).check();
		const upload = dialog.getByRole('button', { name: 'Choose private key file' });
		const keyInput = dialog.getByRole('textbox', { name: 'Private key', exact: true });
		await expectFormFields(dialog);
		assert.equal((await upload.boundingBox())!.width, (await keyInput.boundingBox())!.width);
		await dialog.getByRole('textbox', { name: 'Private key', exact: true }).fill('invalid key');
		await dialog.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(page.locator('[data-ui="toast"]').getByText('Invalid private key or passphrase.')).toBeVisible();
		await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

		await app.getByRole('button', { name: 'Add credential', exact: true }).click();
		await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Imported key fixture');
		await dialog.getByRole('textbox', { name: 'Username', exact: true }).fill('browser-user');
		await dialog.getByRole('radio', { name: 'Private key', exact: true }).check();
		await dialog.locator('input[type=file]').setInputFiles({
			name: 'fixture.pem',
			mimeType: 'application/x-pem-file',
			buffer: Buffer.from(privateKey),
		});
		await expect(keyInput).toHaveValue(privateKey);
		await dialog.getByLabel('Key passphrase', { exact: true }).fill('fixture');
		await dialog.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(app.getByText('Imported key fixture', { exact: true })).toBeVisible();
		const remove = app.getByRole('button', { name: 'Delete · Imported key fixture', exact: true });

		await remove.click();
		const confirmation = page.getByRole('dialog', { name: 'Delete credential', exact: true });
		await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
		await expect(app.getByText('Imported key fixture', { exact: true })).toBeVisible();
		await remove.click();
		await confirmation.getByRole('button', { name: 'Delete', exact: true }).click();
		await expect(app.getByText('Imported key fixture', { exact: true })).toHaveCount(0);

		const response = await host.request(path + '/' + key.id, { method: 'DELETE' });
		assert.equal(response.status, 204);
		await expect(app.getByText('SSH key fixture')).toHaveCount(0);

		for (let index = 1; index <= 5; index++) {
			await host.json(
				path,
				{
					credential: {
						name: `Scroll fixture ${index}`,
						username: 'fixture-user',
						type: 'password',
						password: secret,
					},
				},
				'POST',
				201,
			);
		}
		const cards = app.locator('.credentials-card');
		await expect(cards).toHaveCount(7);

		const cardSizes = () =>
			cards.evaluateAll((items) => items.map((item) => ({ width: item.clientWidth, height: item.clientHeight })));

		await page.setViewportSize({ width: 390, height: 740 });
		await expect(app).toHaveClass(/\bis-compact\b/u);
		const natural = await cardSizes();
		await page.setViewportSize({ width: 390, height: 260 });
		await expect(app).toHaveCSS('height', '260px');
		await expect.poll(cardSizes).toEqual(natural);
		const list = app.locator('.credentials-list');
		await expect.poll(() => list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
		await cards.last().scrollIntoViewIfNeeded();
		await expect(cards.last()).toBeInViewport({ ratio: 1 });
		await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
		expect(browserErrors).toEqual([]);
	},
);
