import { chromium, expect } from '@playwright/test';

const origin = process.argv[2];
if (!/^http:\/\/localhost:\d+$/.test(origin)) throw new Error('Expected a localhost fixture');
const { username, password } = JSON.parse(process.env.NEXUS_FIXTURE_LOGIN);
const browser = await chromium.launch();
try {
	const page = await browser.newPage({ locale: 'en-US' });
	page.setDefaultTimeout(8000);
	await page.route('**/*', (route) =>
		new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
	);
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
	await manager.getByRole('button', { name: 'Remove · Fixture key', exact: true }).click();
	await page
		.getByRole('dialog', { name: 'Remove passkey?' })
		.getByRole('button', { name: 'Remove', exact: true })
		.click();
	await expect(manager.getByText('No passkeys registered')).toBeVisible();
	expect(await signOut()).toBe(false);
	await expect(login).toHaveCount(0);
} finally {
	await browser.close();
}
