import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { expect, type BrowserContextOptions } from '@playwright/test';
import { z } from 'zod';
import { startBrowser } from '../../test/tests/browser-session.js';
import { pluginFixture, startHost } from '../../test/tests/host.js';
import { startWorkspaceSsh } from '../../workspace/tests/fixtures/workspace-ssh.js';

const api = (name: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);

test(
	'touch selects and opens remote files safely, desktop sorting and remote drag keep their real destinations',
	{
		timeout: 90_000,
	},
	async () => {
		await using resources = new AsyncDisposableStack();
		const directory = await mkdtemp(join(tmpdir(), 'nexus-file-actions-'));
		resources.defer(() => rm(directory, { recursive: true, force: true }));
		await mkdir(join(directory, 'destination'));
		await mkdir(join(directory, 'empty'));
		await writeFile(join(directory, 'alpha.txt'), 'alpha file');
		await writeFile(join(directory, 'zulu.txt'), 'zulu file');
		await symlink('alpha.txt', join(directory, 'linked.txt'));
		await symlink('empty', join(directory, 'linked-folder'));
		await symlink('missing.txt', join(directory, 'broken.txt'));
		const server = await startWorkspaceSsh(resources, directory, { sftpOnly: true });
		const host = await startHost(
			resources,
			'@nexus-terminal/file-manager',
			['ssh', 'credentials', 'connections', 'remote-tools', 'file-manager'].map((plugin) =>
				pluginFixture(new URL('../../' + plugin + '/', import.meta.url), '@nexus-terminal/' + plugin),
			),
		);
		const credential = z.object({ id: z.uuid() }).parse(
			await host.json(
				api('credentials') + '/credentials',
				{
					credential: {
						name: 'File fixture',
						username: 'fixture',
						password: 'fixture-only',
						type: 'password',
					},
				},
				'POST',
				201,
			),
		);
		await host.json(
			api('connections') + '/connections',
			{
				connection: {
					name: 'File fixture',
					host: 'sdk-repository.test',
					port: server.port,
					type: 'ssh',
					credentialId: credential.id,
				},
			},
			'POST',
			201,
		);

		async function browser(options: BrowserContextOptions) {
			const { page, origin } = await startBrowser(resources, host.origin, { locale: 'en-US', ...options });
			await page.goto(origin);
			await page.getByLabel('Username', { exact: true }).fill('owner');
			await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
			await page.getByRole('button', { name: 'Sign in', exact: true }).click();
			await page
				.locator('[data-tile="@nexus-terminal/file-manager:applications:main"]')
				.getByRole('button')
				.click();
			const files = page.getByRole('region', { name: 'File Manager', exact: true });
			await files.getByRole('button', { name: 'File fixture', exact: true }).click();
			const trust = page.getByRole('button', { name: 'Trust and connect', exact: true });
			const list = files.locator('.workspace-file-list');

			const row = (name: string) => list.getByRole('button', { name, exact: true });

			await expect(trust.or(row('alpha.txt'))).toBeVisible();
			if (await trust.isVisible()) await trust.click();
			await expect(row('alpha.txt')).toBeVisible();
			return { page, files, row, list };
		}

		const phone = await browser({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
		const alpha = phone.row('alpha.txt');
		await expect(alpha.locator('.workspace-file-modified')).toBeHidden();
		await expect(alpha.locator('.workspace-file-size')).toBeVisible();
		await expect(alpha.locator('.workspace-file-permissions')).toBeVisible();
		const bounds = (await alpha.boundingBox())!;
		const touch = await phone.page.context().newCDPSession(phone.page);
		await touch.send('Input.dispatchTouchEvent', {
			type: 'touchStart',
			touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }],
		});
		const select = phone.page.getByRole('menuitem', { name: 'Select files', exact: true });
		await expect(select).toBeVisible();
		await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		await select.tap();
		await phone.row('destination').tap();
		await expect(alpha).toHaveAttribute('aria-pressed', 'true');
		await expect(phone.row('destination')).toHaveAttribute('aria-pressed', 'true');
		await expect(phone.files.getByText('2 selected', { exact: true })).toBeVisible();
		await phone.files.getByRole('button', { name: 'Finish selecting files', exact: true }).tap();
		await expect(alpha).toHaveAttribute('aria-pressed', 'false');
		await phone.row('linked-folder').tap();
		await expect(phone.row('Parent directory')).toBeVisible();
		await rmdir(join(directory, 'empty'));
		await phone.files.getByRole('button', { name: 'Refresh directory', exact: true }).tap();
		await expect(alpha).toBeVisible();
		const broken = phone.page.waitForResponse((response) =>
			response.url().includes('/files/resolve?path=%2Fbroken.txt'),
		);
		await phone.row('broken.txt').tap();
		assert.equal((await broken).status(), 404);
		await phone.row('linked.txt').tap();
		await expect(phone.page.locator('.monaco-editor .view-lines')).toContainText('alpha file');

		const desktop = await browser({ viewport: { width: 1440, height: 900 } });
		await expect(desktop.row('alpha.txt')).toBeVisible();
		await expect(desktop.row('alpha.txt').locator('.workspace-file-modified')).toBeVisible();
		const directoryRequested = Promise.withResolvers<void>();
		const allowDirectory = Promise.withResolvers<void>();
		await desktop.page.route(
			(url) => url.pathname.endsWith('/directory'),
			async (route) => {
				directoryRequested.resolve();
				await allowDirectory.promise;
				await route.continue();
			},
			{ times: 1 },
		);
		await desktop.row('alpha.txt').click();
		await writeFile(join(directory, 'while-away.txt'), 'created while away');
		try {
			await desktop.page.evaluate(async () => {
				Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
				document.dispatchEvent(new Event('visibilitychange'));
				await Promise.resolve();
				Reflect.deleteProperty(document, 'visibilityState');
				document.dispatchEvent(new Event('visibilitychange'));
			});
			await directoryRequested.promise;
			await expect(desktop.files.locator('.workspace-file-loading')).toHaveCount(0);
			await expect(desktop.row('alpha.txt')).toHaveAttribute('aria-pressed', 'true');
		} finally {
			allowDirectory.resolve();
		}
		await expect(desktop.row('while-away.txt')).toBeVisible();
		await expect(desktop.row('alpha.txt')).toHaveAttribute('aria-pressed', 'true');

		const destinationListing = (url: URL) =>
			url.pathname.endsWith('/directory') && url.searchParams.get('path') === '/destination';

		await desktop.page.route(
			destinationListing,
			(route) => route.fulfill({ status: 503, json: { code: 'WORKSPACE_OPERATION_FAILED' } }),
			{ times: 1 },
		);
		const location = desktop.files.getByRole('combobox', { name: 'Remote path', exact: true });
		const failed = desktop.page.waitForResponse((response) => destinationListing(new URL(response.url())));
		await location.fill('/destination');
		await location.press('Enter');
		assert.equal((await failed).status(), 503);
		await expect(desktop.row('alpha.txt')).toBeVisible();
		const retry = desktop.page.locator('[data-ui="toast"]').getByRole('button', { name: 'Retry', exact: true });
		await expect(retry).toBeVisible();
		const retried = desktop.page.waitForResponse((response) => destinationListing(new URL(response.url())));
		await retry.click();
		assert.equal((await retried).status(), 200);
		await expect(desktop.row('Parent directory')).toBeVisible();
		await desktop.row('Parent directory').click();
		await expect(desktop.row('alpha.txt')).toBeVisible();

		const heading = desktop.files.locator('.workspace-file-columns');
		const fileNames = desktop.list.locator('[data-file-path]').filter({ hasText: /^alpha|^zulu/u });
		await expect(fileNames).toHaveCount(2);
		await expect(fileNames.first()).toHaveAttribute('data-file-path', '/alpha.txt');
		await heading.getByRole('button', { name: 'Name', exact: true }).click();
		await expect(fileNames.first()).toHaveAttribute('data-file-path', '/zulu.txt');
		const size = heading.locator('[data-column="size"]');
		const width = (await size.boundingBox())!.width;
		await size.getByRole('separator').press('ArrowRight');
		await expect.poll(async () => (await size.boundingBox())!.width).toBeGreaterThan(width);
		await expect
			.poll(() => desktop.page.evaluate(() => localStorage.getItem('nexus.workspace.files.columns')))
			.toContain('"size"');
		const name = heading.locator('[data-column="name"]');
		const nameWidth = (await name.boundingBox())!.width;
		await name.getByRole('separator').press('ArrowLeft');
		await expect.poll(async () => (await name.boundingBox())!.width).toBeLessThan(nameWidth);

		await desktop.row('linked.txt').click({ button: 'right' });
		await desktop.page.getByRole('menuitem', { name: 'Permissions', exact: true }).click();
		const permissions = desktop.page.getByRole('dialog', { name: 'Permissions', exact: true });
		await expect(permissions).toContainText('Permissions will change on the symbolic link target.');
		await permissions.getByRole('button', { name: 'Cancel', exact: true }).click();

		await desktop.row('alpha.txt').click();
		await desktop.row('zulu.txt').click({ modifiers: ['Control'] });
		await expect(desktop.row('alpha.txt')).toHaveAttribute('draggable', 'true');
		await expect(desktop.row('zulu.txt')).toHaveAttribute('aria-pressed', 'true');
		const listings: string[] = [];

		function recordListing(request: { url(): string }) {
			const url = new URL(request.url());
			if (url.pathname.endsWith('/directory') && url.searchParams.get('path') === '/') listings.push(url.href);
		}

		desktop.page.on('request', recordListing);
		const [moved] = await Promise.all([
			desktop.page.waitForResponse((response) => response.url().endsWith('/files/transfer'), { timeout: 8000 }),
			desktop.row('alpha.txt').dragTo(desktop.row('destination')),
		]);
		assert.equal(moved.status(), 202);
		await expect
			.poll(async () => {
				try {
					return await readFile(join(directory, 'destination', 'zulu.txt'), 'utf8');
				} catch {
					return undefined;
				}
			})
			.toBe('zulu file');
		await expect(desktop.row('alpha.txt')).toHaveCount(0);
		desktop.page.off('request', recordListing);
		expect(listings).toHaveLength(1);
		await desktop.row('destination').click();
		await desktop.row('alpha.txt').dragTo(desktop.row('Parent directory'));
		await expect
			.poll(async () => {
				try {
					return await readFile(join(directory, 'alpha.txt'), 'utf8');
				} catch {
					return undefined;
				}
			})
			.toBe('alpha file');
		await expect(desktop.row('alpha.txt')).toHaveCount(0);
	},
);
