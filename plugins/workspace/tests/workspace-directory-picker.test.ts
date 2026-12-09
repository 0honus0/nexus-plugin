import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as browserExpect } from '@playwright/test';
import { expect, it } from 'vitest';
import { startBrowser } from '../../test/tests/browser-session.js';
import { collectBrowserErrors } from '../../test/tests/browser-checks.js';
import { pluginFixture, startHost } from '../../test/tests/host.js';
import type { FileEntry } from '../../file-manager/src/shared/workspace-file-types.js';
import { startWorkspaceSsh } from './fixtures/workspace-ssh.js';

const plugin = '@nexus-terminal/workspace';

const path = (name: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);

it('keeps the destination list bounded and reaches folders by keyboard and touch', async () => {
	await using resources = new AsyncDisposableStack();
	const host = await startHost(
		resources,
		plugin,
		['ssh', 'credentials', 'connections', 'remote-tools', 'file-manager', 'workspace'].map((name) =>
			pluginFixture(new URL(`../../${name}/`, import.meta.url), '@nexus-terminal/' + name),
		),
	);
	const directory = await mkdtemp(join(tmpdir(), 'nexus-directory-picker-'));
	resources.defer(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, 'fixture.zip'), 'archive placeholder');
	const ssh = await startWorkspaceSsh(resources, directory);
	const credential = (await host.json(
		path('credentials') + '/credentials',
		{
			credential: { name: 'Directory picker', type: 'password', username: 'fixture', password: 'fixture-only' },
		},
		'POST',
		201,
	)) as { id: string };
	await host.json(
		path('connections') + '/connections',
		{
			connection: {
				name: 'Directory picker',
				host: 'sdk-repository.test',
				port: ssh.port,
				type: 'ssh',
				credentialId: credential.id,
				tags: [],
			},
		},
		'POST',
		201,
	);

	const { page, origin } = await startBrowser(resources, host.origin, {
		viewport: { width: 1280, height: 900 },
		locale: 'en-US',
		hasTouch: true,
		reducedMotion: 'reduce',
	});
	const errors = collectBrowserErrors(page);
	page.setDefaultTimeout(8000);
	await page.goto(origin);
	await page.getByLabel('Username', { exact: true }).fill('owner');
	await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await page.getByRole('button', { name: 'Remote Terminal', exact: true }).first().click();
	const workspace = page.getByRole('region', { name: 'Remote Terminal', exact: true }).first();
	await workspace.getByRole('button', { name: 'Directory picker', exact: true }).click();
	await page
		.getByRole('dialog', { name: 'Verify server identity' })
		.getByRole('button', { name: 'Trust and connect', exact: true })
		.click();

	const count = 12_000;
	const folders = Array.from({ length: count }, (_, index): FileEntry => {
		const name = 'folder-' + String(index + 1).padStart(5, '0');
		return { name, path: '/target/' + name, kind: 'directory', size: 0, modifiedAt: 0, mode: 0o40755 };
	});
	const firstPath = folders[0].path;
	const lastPath = folders.at(-1)!.path;
	const browsedSessions = new Set<string>();
	await page.route(
		(url) => url.pathname.startsWith(path('file-manager') + '/sessions/') && url.pathname.endsWith('/directory'),
		async (route) => {
			const url = new URL(route.request().url());
			const requested = url.searchParams.get('path');
			if (requested === '/target') {
				browsedSessions.add(url.pathname);
				return route.fulfill({ json: { path: requested, entries: folders } });
			}
			if (requested === firstPath || requested === lastPath) {
				return route.fulfill({ json: { path: requested, entries: [] } });
			}
			return route.continue();
		},
	);
	await workspace.locator('[data-file-path="/fixture.zip"]').click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Extract to…', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: 'Extract to…', exact: true });
	const destination = dialog.getByRole('textbox', { name: 'Destination directory', exact: true });
	const list = dialog.getByRole('listbox', { name: 'Subfolders', exact: true });
	await destination.fill('/target');
	await dialog.getByRole('button', { name: 'Browse directories', exact: true }).click();
	const first = list.getByRole('option', { name: folders[0].name, exact: true });
	await browserExpect(first).toBeVisible();
	await browserExpect(first).toHaveAttribute('aria-setsize', String(count));
	expect(await list.getByRole('option').count()).toBeLessThan(25);

	await page.keyboard.press('End');
	const last = list.getByRole('option', { name: folders.at(-1)!.name, exact: true });
	await browserExpect(last).toBeFocused();
	await browserExpect(last).toHaveAttribute('aria-posinset', String(count));
	expect(await list.getByRole('option').count()).toBeLessThan(25);
	await page.keyboard.press('Enter');
	await browserExpect(destination).toHaveValue(lastPath);
	await browserExpect(list.getByRole('option', { name: 'No subfolders' })).toBeVisible();
	const parent = dialog.getByRole('button', { name: 'Parent directory', exact: true });
	await parent.press('Enter');
	await browserExpect(destination).toHaveValue('/target');
	await browserExpect(first).toBeInViewport();
	await page.setViewportSize({ width: 390, height: 820 });
	await first.tap();
	await browserExpect(destination).toHaveValue(firstPath);
	await browserExpect(list.getByRole('option', { name: 'No subfolders' })).toBeVisible();
	await destination.fill('/manual-target');
	await browserExpect(list).toHaveCount(0);
	await browserExpect(destination).toHaveValue('/manual-target');
	await browserExpect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
	await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
	await browserExpect(dialog).toHaveCount(0);

	// The send dialog must browse the destination session, while the source stays selected.
	const target = await startWorkspaceSsh(resources, directory);
	const removed = (await host.json(
		path('connections') + '/connections',
		{
			connection: {
				name: 'Removed destination',
				host: 'sdk-repository.test',
				port: target.port,
				type: 'ssh',
				credentialId: credential.id,
				tags: [],
			},
		},
		'POST',
		201,
	)) as { id: string };
	await host.json(
		path('connections') + '/connections',
		{
			connection: {
				name: 'Transfer destination',
				host: 'sdk-repository.test',
				port: target.port,
				type: 'ssh',
				credentialId: credential.id,
				tags: [],
			},
		},
		'POST',
		201,
	);
	await page.setViewportSize({ width: 1280, height: 900 });
	await workspace.locator('[data-file-path="/fixture.zip"]').click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Send to server', exact: true }).click();
	const send = page.getByRole('dialog', { name: 'Send to server', exact: true });
	await page.setViewportSize({ width: 390, height: 740 });
	await browserExpect(send.getByRole('tab', { name: 'Servers', exact: true })).toBeVisible();
	await browserExpect(send.getByRole('textbox', { name: 'Shared directory', exact: true })).toHaveCount(0);
	const initialHeight = (await send.boundingBox())!.height;
	await send.getByRole('checkbox', { name: 'Transfer destination', exact: true }).check();
	const removedTarget = send.getByRole('checkbox', { name: 'Removed destination', exact: true });
	await removedTarget.check();
	await browserExpect(send.getByRole('button', { name: 'Send to 2', exact: true })).toBeEnabled();
	const deleted = await host.request(path('connections') + '/connections/' + removed.id, { method: 'DELETE' });
	expect(deleted.status, await deleted.text()).toBe(204);
	await browserExpect(removedTarget).toHaveCount(0);
	await browserExpect(send.getByRole('button', { name: 'Send to 1', exact: true })).toBeEnabled();
	await send.getByRole('tab', { name: 'Directories', exact: true }).click();
	const sharedDirectory = send.getByRole('textbox', { name: 'Shared directory', exact: true });
	const shared = await sharedDirectory.inputValue();
	await send.getByRole('button', { name: 'Edit directory for Transfer destination', exact: true }).click();
	await send.getByRole('textbox', { name: 'Individual directory', exact: true }).fill('/target');
	await send.getByRole('button', { name: 'Browse directories', exact: true }).click();
	await page
		.getByRole('dialog', { name: 'Verify server identity' })
		.getByRole('button', { name: 'Trust and connect', exact: true })
		.click();
	const sendList = send.getByRole('listbox', { name: 'Subfolders', exact: true });
	const firstFolder = sendList.getByRole('option', { name: folders[0].name });
	await browserExpect(firstFolder).toBeVisible();
	const parentFolder = sendList.getByRole('option', { name: 'Parent directory', exact: true });
	await browserExpect(parentFolder).toHaveText('..');
	await browserExpect(parentFolder).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
	expect(await sendList.getByRole('option').count()).toBeLessThan(25);
	expect(browsedSessions.size).toBe(2);
	const { height: browserHeight } = (await sendList.boundingBox())!;
	const contentWidth = await sendList.evaluate((list) => {
		const { paddingLeft, paddingRight } = getComputedStyle(list);
		return list.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
	});
	const firstRow = (await firstFolder.boundingBox())!;
	expect(firstRow.width).toBeCloseTo(contentWidth, 0);
	await firstFolder.tap({ position: { x: contentWidth - 10, y: firstRow.height / 2 } });
	await browserExpect(send.getByText(firstPath, { exact: true })).toBeVisible();
	await browserExpect(sendList.getByRole('option', { name: 'No subfolders', exact: true })).toBeVisible();
	expect((await sendList.boundingBox())!.height).toBeCloseTo(browserHeight);
	expect((await send.boundingBox())!.height).toBeCloseTo(initialHeight);
	const selectDirectory = send.getByRole('button', { name: 'Select current directory', exact: true });
	await browserExpect(selectDirectory).toHaveText('');
	await selectDirectory.click();
	await browserExpect(send.getByText(firstPath, { exact: true })).toBeVisible();
	await browserExpect(sharedDirectory).toHaveValue(shared);
	await browserExpect(send.getByRole('button', { name: 'Send to 1', exact: true })).toBeEnabled();
	await browserExpect.poll(() => target.peers.size).toBe(0);
	await send.getByRole('button', { name: 'Cancel', exact: true }).click();
	await browserExpect(send).toHaveCount(0);
	expect(target.terminalRequests).toEqual({ pty: 0, shell: 0, exec: 0 });
	expect(errors).toEqual([]);
}, 60_000);
