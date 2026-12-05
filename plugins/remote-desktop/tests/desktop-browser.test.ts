import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expect } from '@playwright/test';
import { extendPluginActivation } from '../../test/tests/browser-checks.js';
import { startBrowser } from '../../test/tests/browser-session.js';
import { manager as packageManager, pluginFixture, startHost } from '../../test/tests/host.js';
import { ConnectionCatalogSchema } from '../../connections/src/shared/connection-types.js';
import { CredentialSchema } from '../../credentials/src/shared/credentials-types.js';
import { DesktopSessionInputSchema } from '../src/shared/desktop-session.js';

const pluginId = '@nexus-terminal/remote-desktop';
const base = '/api/plugins/' + encodeURIComponent(pluginId);
const connections = '/api/plugins/' + encodeURIComponent('@nexus-terminal/connections');

test('packaged desktop registers a launcher and opens the saved VNC profile', { timeout: 45_000 }, async () => {
	await using resources = new AsyncDisposableStack();
	const host = await startHost(resources, pluginId, [
		pluginFixture(new URL('../../ssh/', import.meta.url), '@nexus-terminal/ssh'),
		pluginFixture(new URL('../../credentials/', import.meta.url), '@nexus-terminal/credentials'),
		pluginFixture(new URL('../../connections/', import.meta.url), '@nexus-terminal/connections'),
		pluginFixture(new URL('../', import.meta.url), pluginId),
	]);
	assert.deepEqual(await host.json(base + '/modes'), { guacamole: false });

	const browser = await startBrowser(resources, host.origin, { locale: 'en-US', reducedMotion: 'reduce' });
	const { page, origin: url } = browser;
	await extendPluginActivation(
		page,
		pluginId,
		`
			context.use({ connections: ['@nexus-terminal/connections', 'connections'] }, ({ plugin, signal }) => {
				window.addEventListener('open-fixture-desktop', (event) => plugin.connections.openDesktop(event.detail), { signal });
			});
			const cancel = context.use({ connections: ['@nexus-terminal/connections', 'connections'] }, ({ plugin, onDispose }) => {
				const probe = (id) => { document.documentElement.dataset.desktopProbe = id; };
				const first = plugin.connections.registerDesktopOpener(probe);
				const last = plugin.connections.registerDesktopOpener(probe);
				first();
				first();
				document.documentElement.dataset.desktopProbe = 'ready';
				onDispose(() => {
					last();
					delete document.documentElement.dataset.desktopProbe;
				});
			});
			window.addEventListener('cancel-desktop-probe', cancel, { once: true, signal: context.signal });
		`,
	);
	const viewFailures: string[] = [];
	page.on('console', (message) => {
		if (message.text().includes('PLUGIN_VIEW_FAILED')) viewFailures.push(message.text());
	});
	await page.goto(url);
	await page.getByRole('textbox', { name: 'Username' }).fill('owner');
	await page.locator('input[type=password]').fill('sdk-fixture-password');
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await page.getByRole('button', { name: 'Remote Desktop', exact: true }).click();
	const desktop = page.getByRole('region', { name: 'Remote Desktop', exact: true });
	const add = desktop.getByRole('button', { name: 'Add connection', exact: true });
	await add.click();
	const editor = page.getByRole('dialog', { name: 'Add connection', exact: true });
	const type = editor.getByRole('combobox', { name: 'Connection type' });
	await expect(type).toHaveText('RDP');
	await expect(editor.getByLabel('Port', { exact: true })).toHaveValue('3389');
	const password = editor.getByLabel('Password', { exact: true });
	await password.fill('rdp-only-password');
	const managerWindow = page.locator('.application-window[aria-label="Connections"]');
	await expect(managerWindow).toHaveCount(0);
	await type.click();
	await page.getByRole('option', { name: 'VNC', exact: true }).click();
	await expect(editor.getByLabel('Port', { exact: true })).toHaveValue('5900');
	await editor.getByLabel('Name', { exact: true }).fill('Desktop fixture');
	await editor.getByLabel('Host', { exact: true }).fill('example.test');
	const credential = editor.getByRole('combobox', { name: 'Saved credential', exact: true });
	await expect(credential).toHaveText('No authentication');
	await editor.getByRole('button', { name: 'Password authentication', exact: true }).click();
	await expect(password).toBeEmpty();
	await password.fill('fixture-desktop-password');
	await editor.getByLabel('Credential name (optional)', { exact: true }).fill('Desktop credential');
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(editor).toHaveCount(0);
	await expect(managerWindow).toHaveCount(0);
	const profile = ConnectionCatalogSchema.parse(await host.json(connections + '/catalog')).connections[0];
	assert.ok(profile?.credentialId);
	const savedCredential = CredentialSchema.parse(
		await host.json(
			'/api/plugins/' +
				encodeURIComponent('@nexus-terminal/credentials') +
				'/credentials/' +
				profile.credentialId,
		),
	);
	assert.equal(savedCredential.name, 'Desktop credential');
	assert.equal(profile.type, 'vnc');
	assert.equal(profile.host, 'example.test');
	assert.equal(profile.port, 5900);
	const { id, createdAt: _createdAt, updatedAt: _updatedAt, ...input } = profile;
	await host.json(connections + '/connections/' + id, { connection: { ...input, tags: ['Review'] } }, 'PUT');
	await expect(add).toHaveCount(0);

	async function launch() {
		await page.evaluate(
			(id) => window.dispatchEvent(new CustomEvent('open-fixture-desktop', { detail: id })),
			profile.id,
		);
	}

	const html = page.locator('html');
	await expect(html).toHaveAttribute('data-desktop-probe', 'ready');
	await launch();
	await expect(html).toHaveAttribute('data-desktop-probe', profile.id);
	await page.evaluate(() => window.dispatchEvent(new Event('cancel-desktop-probe')));
	await expect(html).not.toHaveAttribute('data-desktop-probe');
	await page.clock.install();
	const requested: unknown[] = [];
	await page.route('**' + base + '/sessions', (route) => {
		requested.push(route.request().postDataJSON());
	});
	await launch();
	const card = desktop.locator('.remote-desktop-target');
	const cancel = desktop.getByRole('button', { name: 'Cancel connection to ' + profile.name, exact: true });
	await expect(cancel).toHaveAttribute('aria-busy', 'true');
	await expect(desktop.getByText('Connecting…', { exact: true })).toHaveCount(0);
	const pendingBounds = await card.boundingBox();
	await expect.poll(() => requested.length).toBe(1);
	const first = DesktopSessionInputSchema.parse(requested[0]);
	assert.equal(first.connectionId, profile.id);
	assert.equal(first.mode, 'native');
	await page.clock.fastForward(25_001);
	const toast = page.locator('[data-ui="toast"]').filter({ hasText: 'did not respond in time' });
	await expect(toast).toBeVisible();
	const connect = desktop.getByRole('button', { name: 'Connect to ' + profile.name, exact: true });
	await expect(connect).toBeEnabled();
	assert.deepEqual(await card.boundingBox(), pendingBounds);
	await toast.locator('.ui-toast__close').click();
	const method = desktop.getByRole('group', { name: 'Connection method' });
	await expect(method.getByRole('button', { name: 'Native' })).toHaveAttribute('aria-pressed', 'true');
	await expect(method.getByRole('button', { name: 'Guacd', exact: true })).toBeDisabled();
	const search = desktop.getByRole('searchbox', { name: 'Search name or address' });
	const initialViewport = page.viewportSize();
	assert.ok(initialViewport);
	try {
		for (const width of [320, 390]) {
			await page.setViewportSize({ width, height: 740 });
			await expect
				.poll(() =>
					desktop.locator('.remote-desktop-setup__toolbar').evaluate((element) => {
						const search = element.querySelector('[data-ui="input"]')!.getBoundingClientRect();
						const mode = element.querySelector('.remote-desktop-mode')!.getBoundingClientRect();
						const [guacd, native] = [...element.querySelectorAll('.remote-desktop-mode button')].map(
							(button) => button.getBoundingClientRect(),
						);
						return (
							search.bottom <= mode.top && search.width === mode.width && guacd?.width === native?.width
						);
					}),
				)
				.toBe(true);
		}
	} finally {
		await page.setViewportSize(initialViewport);
	}
	await search.fill('EXAMPLE.test:5900');
	await expect(connect).toBeVisible();
	await expect(desktop.getByRole('combobox', { name: 'Filter by tag' })).toHaveCount(0);
	const heading = desktop.locator('.connection-group__heading').filter({ hasText: 'Review' });
	await search.clear();
	await expect(heading).toHaveAttribute('aria-expanded', 'true');
	await heading.click();
	await expect(connect).toHaveCount(0);
	await search.fill('Review');
	await expect(connect).toBeVisible();
	await search.fill('unmatched host');
	await expect(connect).toHaveCount(0);
	await expect(add).toHaveCount(0);
	await desktop.getByRole('button', { name: 'Clear search' }).click();
	await expect(heading).toHaveAttribute('aria-expanded', 'false');
	await heading.click();
	await expect(connect).toBeVisible();
	const savedDisplay = { width: 918, height: 492, dpi: 96 };
	await page.evaluate(
		({ id, savedDisplay }) => {
			localStorage.setItem('nexus.remote-desktop.display.' + id, JSON.stringify(savedDisplay));
		},
		{ id: profile.id, savedDisplay },
	);
	await connect.click();
	await expect.poll(() => requested.length).toBe(2);
	assert.deepEqual(DesktopSessionInputSchema.parse(requested[1]).display, savedDisplay);
	await cancel.click();
	await expect(connect).toBeEnabled();
	const impact = (await host.json(
		packageManager + '/plugins/' + encodeURIComponent(pluginId) + '/runtime-impact',
	)) as {
		revision: string;
	};
	await host.operation(packageManager + '/reload', { pluginId, impactRevision: impact.revision });
	await expect(desktop).toHaveCount(0);
	await expect(html).toHaveAttribute('data-desktop-probe', 'ready');
	await launch();
	await expect(html).toHaveAttribute('data-desktop-probe', profile.id);
	assert.deepEqual(viewFailures, []);
});
