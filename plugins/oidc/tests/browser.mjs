import { chromium, expect } from '@playwright/test';

const [origin, issuer, fingerprint] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !/^https:\/\/127\.0\.0\.1:\d+$/.test(issuer))
	throw new Error('Expected loopback fixtures');

const { username, password } = JSON.parse(process.env.NEXUS_FIXTURE_LOGIN);
const browser = await chromium.launch({ args: [`--ignore-certificate-errors-spki-list=${fingerprint}`] });
try {
	const context = await browser.newContext({ locale: 'en-US' });
	await context.route('**/*', (route) =>
		[origin, issuer].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort(),
	);
	const page = await context.newPage();
	page.setDefaultTimeout(8000);
	const login = page.getByRole('button', { name: 'OpenID Connect', exact: true });
	const app = page.getByRole('region', { name: 'OIDC', exact: true });
	await page.goto(origin);
	await page.getByLabel('Username', { exact: true }).fill(username);
	await page.getByLabel('Password', { exact: true }).fill(password);
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await page.getByRole('button', { name: 'OIDC', exact: true }).click();
	await app.getByLabel('Issuer URL', { exact: true }).fill(issuer);
	await app.getByLabel('Client ID', { exact: true }).fill('fixture-client');
	const save = app.getByRole('button', { name: 'Verify and save', exact: true });
	const site = app.getByLabel('Nexus origin', { exact: true });
	await expect(save).toBeDisabled();
	await app.getByLabel('Client secret', { exact: true }).fill('fixture-only');
	await expect(save).toBeEnabled();
	await site.fill('https://other.example');
	await site.blur();
	await expect(save).toBeDisabled();
	await expect(site).toHaveAttribute('aria-invalid', 'true');
	await site.fill(origin);
	await expect(save).toBeEnabled();
	const form = app.locator('.oidc-app');
	const viewport = page.viewportSize();
	await app.getByRole('button', { name: 'Maximize', exact: true }).click();
	await expect.poll(() => form.evaluate((el) => el.offsetWidth)).toBe(viewport.width);
	await app.getByRole('button', { name: 'Restore window', exact: true }).click();
	await expect.poll(() => form.evaluate((el) => el.parentElement.clientWidth)).toBeLessThan(viewport.width);
	const desktopWidth = await form.evaluate((element) => element.parentElement.clientWidth);
	for (const width of [320, 390, viewport.width]) {
		await page.setViewportSize({ width, height: viewport.height });
		await expect
			.poll(() =>
				form.evaluate((element) => ({
					width: element.offsetWidth,
					overflow: element.scrollWidth - element.clientWidth,
				})),
			)
			.toEqual({ width: width === viewport.width ? desktopWidth : width, overflow: 0 });
		await save.click({ trial: true });
	}
	await save.click();
	await expect(app.getByText('Configured', { exact: true })).toBeVisible();
	await expect(app.getByLabel('Client secret', { exact: true })).toHaveValue('');
	await expect(save).toBeEnabled();
	await app.getByLabel('Client ID', { exact: true }).fill('different-client');
	await expect(save).toBeDisabled();
	await app.getByLabel('Client ID', { exact: true }).fill('fixture-client');
	await expect(save).toBeEnabled();

	// A stale dialog must not remove a newly verified binding, even when both
	// windows use the same client ID and change only the authentication method.
	await app.getByRole('button', { name: 'Clear configuration', exact: true }).click();
	const confirm = page.getByRole('button', { name: 'Clear', exact: true });
	await expect(confirm).toBeVisible();
	const second = await context.newPage();
	second.setDefaultTimeout(8000);
	await second.goto(origin);
	await second.getByRole('button', { name: 'OIDC', exact: true }).click();
	const current = second.getByRole('region', { name: 'OIDC', exact: true });
	await current.getByRole('combobox').click();
	const method = 'Client secret in request body';
	await second.getByRole('option', { name: method, exact: true }).click();
	const rebound = second.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/binding/finish'));
	await current.getByRole('button', { name: 'Verify and save', exact: true }).click();
	expect((await rebound).status()).toBe(200);
	await second.close();
	const stale = page.waitForResponse(
		(r) => r.request().method() === 'DELETE' && new URL(r.url()).pathname.endsWith('/configuration'),
	);
	await confirm.click();
	expect((await stale).status()).toBe(409);
	await expect(confirm).toBeHidden();
	await expect(app.getByRole('combobox')).toContainText(method);
	await app.getByRole('button', { name: 'Clear configuration', exact: true }).click();
	await page.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(app.getByText('Configured', { exact: true })).toBeVisible();
	expect((await page.request.post(origin + '/api/auth/logout', { data: {} })).status()).toBe(204);
	await page.goto(origin);
	await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
	const verify = context.waitForEvent('response', {
		predicate: (r) => r.url().endsWith('/oidc/finish'),

		timeout: 10000,
	});
	await login.click();
	expect((await verify).status()).toBe(200);
	await page.getByRole('button', { name: 'Settings', exact: true }).waitFor();
	const state = await (await page.request.get(origin + '/api/auth/state')).json();
	expect(state.account.username).toBe(username);
} finally {
	await browser.close();
}
