import { chromium, expect } from '@playwright/test';
import { expectRaisedEmptyState } from '../../../scripts/browser-fixtures.mjs';

const origin = process.argv[2];
if (!/^http:\/\/localhost:\d+$/.test(origin)) throw new Error('Expected a localhost fixture');
const { username, password } = JSON.parse(process.env.NEXUS_FIXTURE_LOGIN);
const browser = await chromium.launch();
try {
	const context = await browser.newContext({ locale: 'en-US' });
	context.setDefaultTimeout(8000);
	await context.route('**/*', (route) =>
		new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
	);
	const page = await context.newPage();
	page.on('pageerror', (error) => console.error(error.name, error.message));
	page.on('response', (response) => {
		if (response.status() >= 400) console.error(response.status(), new URL(response.url()).pathname);
	});
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('WebAuthn.enable');
	await cdp.send('WebAuthn.addVirtualAuthenticator', {
		options: {
			protocol: 'ctap2',
			transport: 'internal',
			hasResidentKey: true,
			hasUserVerification: true,
			isUserVerified: true,
			automaticPresenceSimulation: true,
		},
	});

	const login = page.getByRole('button', { name: 'Passkey', exact: true });
	const launch = page
		.locator('[data-tile="@nexus-terminal/passkey:applications:main"]')
		.getByRole('button', { name: 'Passkeys', exact: true });
	const manager = page.getByRole('region', { name: 'Passkeys', exact: true });
	const passwordLogin = page.getByRole('button', { name: 'Sign in', exact: true });
	await page.goto(origin);
	await passwordLogin.waitFor();
	await expect(login).toHaveCount(0);
	await page.getByLabel('Username', { exact: true }).fill(username);
	await page.getByLabel('Password', { exact: true }).fill(password);
	await passwordLogin.click();
	await launch.click();
	for (const [width, height] of [
		[320, 568],
		[390, 844],
		[1440, 900],
	]) {
		await page.setViewportSize({ width, height });
		const empty = manager.locator('[data-ui="empty-state"]');
		await expect(empty).toBeVisible();
		if (width === 1440) {
			const maximize = manager.getByRole('button', { name: 'Maximize', exact: true });
			if (await maximize.isVisible()) await maximize.click();
		}
		const hint = empty.getByText(/Add device biometrics/);
		await expect(hint).toBeVisible();
		await expect
			.poll(() =>
				hint.evaluate((el) => {
					const lines = Math.round(
						el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight),
					);
					return { singleLine: lines === 1, overflow: el.scrollWidth > el.clientWidth };
				}),
			)
			.toEqual({ singleLine: width === 1440, overflow: false });
		await expectRaisedEmptyState(empty);
	}
	await manager.getByRole('button', { name: 'Add passkey', exact: true }).click();
	await manager.getByRole('button', { name: /^Rename / }).click();
	const rename = page.getByRole('dialog', { name: 'Rename passkey' });
	await rename.getByRole('textbox').fill('Fixture key');
	await rename.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(manager.getByText('Fixture key', { exact: true })).toBeVisible();

	async function signOut() {
		const response = await page.request.post(origin + '/api/auth/logout', { data: {} });
		expect(response.status()).toBe(204);
		await page.goto(origin);
		await passwordLogin.waitFor();
		const state = await (await page.request.get(origin + '/api/auth/state')).json();
		expect(state.account).toBeNull();
		return state.methods.some((method) => method.id === 'passkey');
	}

	expect(await signOut()).toBe(true);
	const verification = page.waitForResponse((response) => response.url().endsWith('/passkey/verify'));
	await login.click();
	expect((await verification).status()).toBe(200);
	await launch.click();
	const current = await (await page.request.get(origin + '/api/auth/state')).json();
	expect(current.account?.username).toBe(username);
	// Both tabs see the same key until the second one tries to remove the stale row.
	const other = await context.newPage();
	await other.goto(origin);
	await other
		.locator('[data-tile="@nexus-terminal/passkey:applications:main"]')
		.getByRole('button', { name: 'Passkeys', exact: true })
		.click();
	const stale = other.getByRole('region', { name: 'Passkeys', exact: true });
	await stale.getByRole('button', { name: 'Remove · Fixture key', exact: true }).click();
	await manager.getByRole('button', { name: 'Remove · Fixture key', exact: true }).click();
	await expect(page.getByRole('dialog', { name: 'Remove passkey?' })).toContainText(
		'The passkey stays on your device',
	);
	await page
		.getByRole('dialog', { name: 'Remove passkey?' })
		.getByRole('button', { name: 'Remove', exact: true })
		.click();
	await expect(manager.getByText('No passkeys registered')).toBeVisible();
	const dialog = other.getByRole('dialog', { name: 'Remove passkey?' });
	const removed = other.waitForResponse(
		(response) => response.request().method() === 'DELETE' && response.url().includes('/passkeys/'),
	);
	await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
	expect((await removed).status()).toBe(404);
	await expect(dialog).toHaveCount(0);
	await expect(stale.getByText('No passkeys registered')).toBeVisible();
	await other.close();
	expect(await signOut()).toBe(false);
	await expect(login).toHaveCount(0);
} finally {
	await browser.close();
}
