import { chromium, expect } from '@playwright/test';
import { it } from 'vitest';
import { pluginFixture, reload, startHost } from '../../test/tests/host.js';
import { collectBrowserErrors, expectFormFields } from '../../test/tests/browser-checks.js';
import { OidcBindingAuthorizationSchema, OidcStatusSchema, oidcCallbackPath } from '../src/shared/oidc-http-types.js';
import { startProvider } from './fixtures/oidc-provider.js';

const id = '@nexus-terminal/oidc';

const path = '/api/plugins/' + encodeURIComponent(id);

it('binds an account before configuration and accepts only a valid signature for the bound subject', async () => {
	await using resources = new AsyncDisposableStack();
	const provider = await startProvider(resources);
	const host = await startHost(resources, id, [pluginFixture(new URL('../', import.meta.url), id)], {
		certificateAuthority: provider.certificateAuthority,
	});
	const unauthorized = await fetch(host.origin + path + '/configuration');
	expect(unauthorized.status).toBe(401);
	await unauthorized.body?.cancel();
	for (const action of ['start', 'finish']) {
		const response = await fetch(host.origin + path + '/binding/' + action, { method: 'POST' });
		expect(response.status).toBe(401);
		await response.body?.cancel();
	}

	const browser = await chromium.launch({
		headless: true,
		args: ['--host-resolver-rules=MAP sdk-repository.test 127.0.0.1'],
	});
	resources.defer(() => browser.close());
	const page = await browser.newPage({ locale: 'en-US', ignoreHTTPSErrors: true });
	const errors = collectBrowserErrors(page);
	page.setDefaultTimeout(8000);
	await page.goto(host.origin);
	await expect(page.getByRole('button', { name: 'OpenID Connect', exact: true })).toHaveCount(0);
	await page.getByLabel('Username', { exact: true }).fill('owner');
	await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();

	const app = page.getByRole('region', { name: 'OpenID Connect', exact: true });
	const initialConfig = Promise.withResolvers<void>();
	await page.route(
		host.origin + path + '/configuration',
		async (route) => {
			await initialConfig.promise;
			await route.continue();
		},
		{ times: 1 },
	);
	try {
		await page.getByRole('button', { name: 'OpenID Connect', exact: true }).click();
		await expect(app.getByLabel('Issuer URL', { exact: true })).toBeDisabled();
	} finally {
		initialConfig.resolve();
	}
	const clientFields = app.locator('.oidc-fields').first();
	const form = app.locator('form');
	const save = form.getByRole('button', { name: 'Verify and save', exact: true });
	const callback = app.getByLabel('Redirect URI', { exact: true });
	await expect(form.locator('[data-ui="section"][data-appearance="panel"]')).toHaveCount(0);
	await expect(form.getByRole('heading', { name: 'Identity provider' })).toBeVisible();
	await expect(form.getByRole('heading', { name: 'Sign-in and redirect' })).toBeVisible();
	await expect(form.locator('button[type="submit"]')).toHaveCount(1);

	const fieldsLayout = () =>
		clientFields.evaluate((row) => {
			const [issuer, clientId, authMethod] = [...row.children].map((field) => field.getBoundingClientRect());
			return {
				issuerFullRow: issuer!.width > clientId!.width,
				pairedShareRow: clientId!.top === authMethod!.top && clientId!.right <= authMethod!.left,
			};
		});

	const saveAlignment = () =>
		callback.evaluate((input) => {
			const field = input.closest('[data-ui="input"]')!.getBoundingClientRect();
			const form = input.closest('form')!;
			const footer = form.querySelector('.oidc-footer')!.getBoundingClientRect();
			const button = form.querySelector('button[type="submit"]')!.getBoundingClientRect();
			return {
				flushWithFooter: Math.abs(button.left - footer.left) <= 1 && Math.abs(button.right - footer.right) <= 1,
				insideFooter: button.top >= footer.top && button.bottom <= footer.bottom && footer.top > field.bottom,
			};
		});

	await expect.poll(fieldsLayout).toEqual({ issuerFullRow: true, pairedShareRow: true });
	await expect.poll(saveAlignment).toEqual({ flushWithFooter: true, insideFooter: true });
	const wideViewport = page.viewportSize()!;
	await page.setViewportSize({ width: 420, height: 800 });
	await expect.poll(fieldsLayout).toEqual({ issuerFullRow: false, pairedShareRow: false });
	await expect(save).toBeVisible();
	await expect.poll(saveAlignment).toEqual({ flushWithFooter: true, insideFooter: true });
	await page.setViewportSize(wideViewport);

	await expect(save).toBeDisabled();
	const discoveryUrl = provider.issuer + '/.well-known/openid-configuration';
	const issuer = app.getByLabel('Issuer URL', { exact: true });
	const clientId = app.getByLabel('Client ID', { exact: true });
	const clientSecret = app.getByLabel('Client secret', { exact: true });
	await issuer.fill(discoveryUrl);
	await clientId.fill(provider.clientId);
	await clientSecret.fill(provider.secret);
	await expect(app.getByLabel('Allowed subject (sub)', { exact: true })).toHaveCount(0);
	const before = OidcStatusSchema.parse(await host.json(path + '/configuration'));
	expect(before.config).toBeNull();
	expect(before.callbackPath).toBe(oidcCallbackPath);
	const callbackUrl = host.origin + oidcCallbackPath;
	await expect(callback).toHaveCount(1);
	await expect(callback).toHaveValue(callbackUrl);
	await expect(callback).toBeEnabled();
	await expect(callback).not.toBeEditable();
	await expect(form.getByRole('button', { name: 'Copy Redirect URI', exact: true })).toBeEnabled();
	await expect(save).toBeEnabled();
	await expectFormFields(form);

	const startUrl = host.origin + path + '/binding/start';
	const finishUrl = host.origin + path + '/binding/finish';
	const config = {
		issuer: provider.issuer,
		clientId: provider.clientId,
		clientSecret: provider.secret,
		origin: host.origin,
		authMethod: 'client_secret_basic',
	};
	const unverified = await page.request.put(host.origin + path + '/configuration', {
		data: { ...config, subject: provider.ownerSubject },
	});
	expect(unverified.status()).toBe(404);
	const started = await page.request.post(startUrl, { data: config });
	const { transaction, authorizationUrl } = OidcBindingAuthorizationSchema.parse(await started.json());
	expect(new URL(authorizationUrl).searchParams.get('redirect_uri')).toBe(callbackUrl);
	const wrongState = await page.request.post(finishUrl, { data: { transaction, query: '?state=wrong&code=unused' } });
	expect(wrongState.status()).toBe(400);
	expect(OidcStatusSchema.parse(await host.json(path + '/configuration')).config).toBeNull();

	provider.setAuthorizationDenied(true);
	const [deniedPopup, denied] = await Promise.all([
		page.context().waitForEvent('page'),
		page.waitForResponse(finishUrl),
		save.click(),
	]);
	expect(denied.status()).toBe(400);
	await expect.poll(() => deniedPopup.isClosed()).toBe(true);
	await expect(page).toHaveURL(host.origin + '/');
	await expect(issuer).toHaveValue(discoveryUrl);
	await expect(clientId).toHaveValue(provider.clientId);
	await expect(clientSecret).toHaveValue(provider.secret);
	await expect(save).toBeEnabled();
	expect(OidcStatusSchema.parse(await host.json(path + '/configuration')).config).toBeNull();

	provider.setAuthorizationDenied(false);
	const [popup, completed] = await Promise.all([
		page.context().waitForEvent('page'),
		page.waitForResponse(finishUrl),
		save.click(),
	]);
	expect(completed.status()).toBe(200);
	await expect.poll(() => popup.isClosed()).toBe(true);
	const replayBinding = await page.request.post(finishUrl, { data: completed.request().postDataJSON() });
	expect(replayBinding.status()).toBe(400);
	await expect(page).toHaveURL(host.origin + '/');
	await expect(app.getByText('Configured', { exact: true })).toBeVisible();
	await expect(app.getByLabel('Allowed subject (sub)', { exact: true })).toHaveCount(0);
	await expect(save).toBeVisible();
	await expect(form.locator('button[type="submit"]')).toHaveCount(1);
	await expect(app.getByRole('button', { name: 'Clear configuration', exact: true })).toBeVisible();
	await expect(clientSecret).toHaveValue('');
	const saved = await host.json(path + '/configuration');
	expect(saved).not.toHaveProperty('config.clientSecret');
	expect(OidcStatusSchema.parse(saved).config?.subject).toBe(provider.ownerSubject);
	const discoveriesBeforeReload = provider.discoveries;
	await reload(host, id);

	await page.setViewportSize({ width: 412, height: 839 });
	expect((await page.request.post(host.origin + '/api/auth/logout', { data: {} })).ok()).toBe(true);
	await page.goto(host.origin);
	const login = page.getByRole('button', { name: 'OpenID Connect', exact: true });

	const loginResult = () =>
		page
			.context()
			.waitForEvent(
				'response',
				(response) =>
					response.url().startsWith(host.origin + '/api/auth/plugins/') &&
					response.url().endsWith('/oidc/finish'),
			);

	provider.setSubject('unbound-subject');
	const [rejectedPopup, providerRequest, rejected] = await Promise.all([
		page.context().waitForEvent('page'),
		page.context().waitForEvent('request', (request) => request.url().startsWith(provider.issuer + '/authorize?')),
		loginResult(),
		login.click(),
	]);
	expect(new URL(providerRequest.url()).searchParams.get('redirect_uri')).toBe(callbackUrl);
	expect(rejected.status()).toBe(401);
	await expect.poll(() => rejectedPopup.isClosed()).toBe(true);
	await expect(page).toHaveURL(host.origin + '/login');
	await expect(page.getByText('OpenID Connect sign-in could not be verified.', { exact: true })).toBeVisible();
	await expect(login).toBeEnabled();

	provider.setSubject(provider.ownerSubject);
	provider.setValidSignature(false);
	const [invalidSignature] = await Promise.all([loginResult(), login.click()]);
	expect(invalidSignature.status()).toBe(401);
	await expect(login).toBeVisible();

	provider.setValidSignature(true);
	const finish = Promise.withResolvers<void>();

	const loginFinishUrl = (url: URL) =>
		url.pathname.startsWith('/api/auth/plugins/') && url.pathname.endsWith('/oidc/finish');

	const loginStartUrl = host.origin + '/api/auth/plugins/' + Buffer.from(id).toString('base64url') + '/oidc/start';

	await page.context().route(
		loginFinishUrl,
		async (route) => {
			await finish.promise;
			await route.continue();
		},
		{ times: 1 },
	);
	const accepted = loginResult();
	await page.evaluate(() => (document.documentElement.dataset.oidcLoginDocument = 'true'));
	try {
		const [loginPopup] = await Promise.all([
			page.context().waitForEvent('page'),
			page.context().waitForEvent('request', (request) => loginFinishUrl(new URL(request.url()))),
			login.click(),
		]);
		expect(loginPopup.isClosed()).toBe(false);
		await expect(page).toHaveURL(host.origin + '/login');
		await expect(page.locator('.app-startup')).toHaveCount(0);
		await expect(login).toHaveAttribute('aria-busy', 'true');
	} finally {
		finish.resolve();
	}
	const acceptedResponse = await accepted;
	const cookie = (await acceptedResponse.request().allHeaders()).cookie;
	expect(cookie?.includes('nexus.oidc.'), 'OIDC browser transaction cookie is present').toBe(true);
	expect(provider.tokensIssued, 'each callback exchanged its authorization code').toBe(4);
	expect(acceptedResponse.status()).toBe(200);
	await expect(page).toHaveURL(host.origin + '/');
	await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
	await expect(page.locator('html')).toHaveAttribute('data-oidc-login-document', 'true');

	const replay = await page.request.post(acceptedResponse.url(), {
		headers: { cookie },
		data: acceptedResponse.request().postDataJSON(),
	});
	expect(replay.status()).toBe(401);
	expect(provider.tokensIssued).toBe(4);
	expect(provider.discoveries - discoveriesBeforeReload).toBe(1);

	expect((await page.request.post(host.origin + '/api/auth/logout', { data: {} })).ok()).toBe(true);
	await page.goto(host.origin);
	const returnToNexus = Promise.withResolvers<void>();

	const providerAuthorization = (url: URL) => url.href.startsWith(provider.issuer + '/authorize?');

	let callbackReadInterrupted = false;
	await page.context().route(host.origin + '/api/auth/state', async (route) => {
		if (!callbackReadInterrupted && route.request().frame().page() !== page) {
			callbackReadInterrupted = true;
			await route.abort('internetdisconnected');
		} else await route.continue();
	});
	await page.context().route(
		providerAuthorization,
		async (route) => {
			await returnToNexus.promise;
			await route.continue();
		},
		{ times: 1 },
	);
	const recovered = loginResult();
	try {
		const [callbackPage] = await Promise.all([
			page.context().waitForEvent('page'),
			page.context().waitForEvent('request', {
				predicate: (request) => providerAuthorization(new URL(request.url())),

				timeout: 8000,
			}),
			login.click(),
		]);
		await page.setViewportSize(wideViewport);
		await page.reload();
		await expect(login).toBeEnabled();
		const otherLogin = await page.request.post(loginStartUrl, { data: { origin: host.origin } });
		expect(otherLogin.ok()).toBe(true);
		expect(otherLogin.headers()['set-cookie']).toMatch(/^nexus\.oidc\.[\w-]+=\S+/u);
		returnToNexus.resolve();
		expect((await recovered).status()).toBe(200);
		expect(callbackReadInterrupted).toBe(true);
		await expect(callbackPage).toHaveURL(host.origin + '/');
		await expect(callbackPage.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
		await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
	} finally {
		returnToNexus.resolve();
	}
	expect(provider.tokensIssued).toBe(5);
	expect(errors).toEqual([]);
}, 60_000);
