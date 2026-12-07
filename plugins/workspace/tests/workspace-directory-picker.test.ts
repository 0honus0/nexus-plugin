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
	await send.getByRole('checkbox', { name: 'Transfer destination', exact: true }).check();
	await send.getByRole('button', { name: 'Connect to browse directories', exact: true }).click();
	await page
		.getByRole('dialog', { name: 'Verify server identity' })
		.getByRole('button', { name: 'Trust and connect', exact: true })
		.click();
	const sendDestination = send.getByRole('textbox', { name: 'Destination directory', exact: true });
	await sendDestination.fill('/target');
	await send.getByRole('button', { name: 'Browse directories', exact: true }).click();
	const sendList = send.getByRole('listbox', { name: 'Subfolders', exact: true });
	await browserExpect(sendList.getByRole('option', { name: folders[0].name })).toBeVisible();
	expect(await sendList.getByRole('option').count()).toBeLessThan(25);
	expect(browsedSessions.size).toBe(2);
	await send.getByRole('button', { name: 'Cancel', exact: true }).click();
	await browserExpect(send).toHaveCount(0);
	await browserExpect.poll(() => target.peers.size).toBe(0);
	expect(target.terminalRequests).toEqual({ pty: 0, shell: 0, exec: 0 });
	expect(errors).toEqual([]);
}, 60_000);
