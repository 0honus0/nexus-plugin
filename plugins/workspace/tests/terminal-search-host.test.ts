import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as browserExpect } from '@playwright/test';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { startBrowser } from '../../test/tests/browser-session';
import { pluginFixture, startHost } from '../../test/tests/host';
import { startWorkspaceSsh } from './fixtures/workspace-ssh';

const resource = (name: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);

it('searches live SSH scrollback with keyboard and touch without sending search input', async () => {
	await using resources = new AsyncDisposableStack();
	const host = await startHost(
		resources,
		'@nexus-terminal/workspace',
		['ssh', 'credentials', 'connections', 'remote-tools', 'file-manager', 'workspace'].map((name) =>
			pluginFixture(new URL('../../' + name + '/', import.meta.url), '@nexus-terminal/' + name),
		),
	);
	const directory = await mkdtemp(join(tmpdir(), 'nexus-terminal-search-'));
	resources.defer(() => rm(directory, { recursive: true, force: true }));
	const ssh = await startWorkspaceSsh(resources, directory);
	const { id: credentialId } = z.object({ id: z.uuid() }).parse(
		await host.json(
			resource('credentials') + '/credentials',
			{
				credential: {
					name: 'Search fixture',
					username: 'fixture',
					password: 'fixture-only',
					type: 'password',
				},
			},
			'POST',
			201,
		),
	);
	for (const name of ['Search SSH Alpha', 'Search SSH Beta']) {
		await host.json(
			resource('connections') + '/connections',
			{ connection: { name, host: 'sdk-repository.test', port: ssh.port, type: 'ssh', credentialId, tags: [] } },
			'POST',
			201,
		);
	}
	const { page, origin } = await startBrowser(resources, host.origin, {
		viewport: { width: 1280, height: 800 },
		hasTouch: true,
		isMobile: true,
		locale: 'en-US',
		reducedMotion: 'reduce',
	});
	page.setDefaultTimeout(8_000);

	await page.goto(origin);
	await page.getByLabel('Username', { exact: true }).fill('owner');
	await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await page
		.locator('[data-tile="@nexus-terminal/workspace:applications:main"]')
		.getByRole('button', { name: 'Remote Terminal', exact: true })
		.click();
	const workspace = page.getByRole('region', { name: 'Remote Terminal', exact: true }).first();
	const searchPanel = workspace.getByRole('search', { name: 'Find in terminal' });
	const query = searchPanel.getByRole('searchbox', { name: 'Search terminal output' });
	const result = searchPanel.getByRole('status');
	const launcher = workspace.getByRole('button', { name: 'Find in terminal' });
	await workspace.getByRole('button', { name: 'Search SSH Alpha', exact: true }).click();
	await page.getByRole('button', { name: 'Trust and connect', exact: true }).click();
	const alpha = workspace.getByRole('tab', { name: 'Search SSH Alpha', exact: true });
	await browserExpect(alpha).toHaveAttribute('aria-description', 'Connected');
	const terminal = workspace.locator('.workspace-terminal:visible');
	const rows = terminal.locator('.xterm-rows');
	const terminalInput = terminal.locator('.xterm-helper-textarea');
	const needle = 'scrollback-needle';
	let received = '';
	ssh.channels[0].on('data', (data: Buffer) => (received += data.toString()));
	ssh.channels[0].write(`${needle} first\r\n${'filler\r\n'.repeat(100)}${needle} later\r\nready-to-find\r\n`);
	await browserExpect(rows).toContainText('ready-to-find');
	await browserExpect(rows).not.toContainText(`${needle} first`);

	const remotePath = workspace.getByRole('combobox', { name: 'Remote path' });
	await remotePath.press('Control+f');
	await browserExpect(remotePath).toBeFocused();
	await browserExpect(searchPanel).toBeHidden();

	await terminalInput.press('Control+f');
	await browserExpect(query).toBeFocused();
	await query.fill(needle);
	await browserExpect(result).toHaveText('1 of 2');
	await browserExpect(rows).toContainText(`${needle} first`);
	const highlights = terminal.locator('.xterm-find-result-decoration');
	await browserExpect(highlights.first()).toBeVisible();
	await query.press('Enter');
	await browserExpect(result).toHaveText('2 of 2');
	await browserExpect(rows).toContainText(`${needle} later`);
	await query.press('Shift+Enter');
	await browserExpect(result).toHaveText('1 of 2');
	await query.fill('missing terminal text');
	await browserExpect(result).toHaveText('No matches');
	await query.press('Escape');
	await browserExpect(searchPanel).toBeHidden();
	await browserExpect(highlights).toHaveCount(0);
	await browserExpect(terminalInput).toBeFocused();
	await terminalInput.press('Meta+f');
	await browserExpect(query).toBeFocused();
	await query.press('Escape');
	await terminalInput.press('z');
	await browserExpect.poll(() => received).toBe('z');
	ssh.channels[0].write('\x1b[?1049h\x1b[Hfull-screen-token\r\n');
	await browserExpect(rows).toContainText('full-screen-token');
	await terminalInput.press('Control+f');
	await query.fill('full-screen-token');
	await browserExpect(result).toHaveText('1 of 1');
	await query.fill(needle);
	await browserExpect(result).toHaveText('No matches');
	ssh.channels[0].write('\x1b[?1049l');
	await browserExpect(result).toHaveText(/^[12] of 2$/u);
	await query.press('Escape');

	const screen = terminal.locator('.xterm-screen');
	const wideWidth = await screen.evaluate((element) => element.clientWidth);
	await page.setViewportSize({ width: 320, height: 800 });
	await browserExpect(workspace.locator('.workspace-surface:visible')).toHaveAttribute('data-profile', 'compact');
	await browserExpect.poll(() => screen.evaluate((element) => element.clientWidth)).toBeLessThan(wideWidth);
	const toolbar = workspace.locator('.workspace-navigation:visible');
	await browserExpect(toolbar.getByRole('button', { name: 'Find in terminal', exact: true })).toBeVisible();
	await browserExpect(toolbar.getByRole('button', { name: 'Keyboard', exact: true })).toHaveAttribute(
		'aria-pressed',
		'false',
	);
	await browserExpect(searchPanel).toBeHidden();
	const terminalRows = rows.locator(':scope > div');
	const closedRows = await terminalRows.count();
	const closedHeight = (await terminal.boundingBox())!.height;
	await launcher.tap();
	await browserExpect(query).toBeFocused();
	await browserExpect.poll(() => terminalRows.count()).toBeLessThan(closedRows);
	await query.fill(needle);
	const firstMatch = terminalRows.filter({ hasText: needle });
	await browserExpect(result).toHaveText('1 of 2');
	await browserExpect(rows).toContainText(`${needle} first`);
	await browserExpect(firstMatch).toBeVisible();
	await browserExpect
		.poll(async () => {
			const [match, bar, viewport] = await Promise.all([
				firstMatch.boundingBox(),
				searchPanel.boundingBox(),
				terminal.boundingBox(),
			]);
			return !!match && !!bar && !!viewport && match.y >= bar.y + bar.height && viewport.height < closedHeight;
		})
		.toBe(true);
	const next = searchPanel.getByRole('button', { name: 'Next match' });
	const previous = searchPanel.getByRole('button', { name: 'Previous match' });
	const close = searchPanel.getByRole('button', { name: 'Close terminal search' });
	for (const control of [query, next, previous, close]) await browserExpect(control).toBeInViewport({ ratio: 1 });
	const countBeforeTap = await result.innerText();
	await next.tap();
	await browserExpect(result).not.toHaveText(countBeforeTap);
	await previous.tap();
	await browserExpect(result).toHaveText(countBeforeTap);
	await close.tap();
	await browserExpect(launcher).toBeFocused();
	await browserExpect.poll(async () => (await terminal.boundingBox())?.height).toBe(closedHeight);

	await launcher.tap();
	await query.fill(needle);
	await workspace.getByRole('button', { name: 'New session', exact: true }).click();
	await browserExpect(searchPanel).toBeHidden();
	const connectionSearch = workspace.getByRole('textbox', { name: 'Search name, address or tag' });
	await connectionSearch.press('Control+f');
	await browserExpect(connectionSearch).toBeFocused();
	await browserExpect(searchPanel).toBeHidden();
	await workspace.getByRole('button', { name: 'Search SSH Beta', exact: true }).click();
	await page.getByRole('button', { name: 'Trust and connect', exact: true }).click();
	const beta = workspace.getByRole('tab', { name: 'Search SSH Beta', exact: true });
	await browserExpect(beta).toHaveAttribute('aria-description', 'Connected');
	expect(ssh.channels).toHaveLength(2);
	ssh.channels[1].write('only-on-beta\r\n');
	await browserExpect(rows).toContainText('only-on-beta');
	await launcher.tap();
	await query.fill(needle);
	await browserExpect(result).toHaveText('No matches');
	await query.fill('only-on-beta');
	await browserExpect(result).toHaveText('1 of 1');
	await alpha.click();
	await browserExpect(searchPanel).toBeHidden();
	await launcher.tap();
	await browserExpect(query).toHaveValue('');
	expect(received).toBe('z');
}, 90_000);
