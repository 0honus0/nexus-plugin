import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { promisify } from 'node:util';
import { expect, type WebSocketRoute } from '@playwright/test';
import ssh2 from 'ssh2';
import { CredentialSchema } from '../../credentials/src/shared/credentials-types.js';
import { collectBrowserErrors } from '../../test/tests/browser-checks.js';
import { startBrowser } from '../../test/tests/browser-session.js';
import { pluginFixture, setEnabled, startHost } from '../../test/tests/host.js';
import { startWorkspaceSsh } from './fixtures/workspace-ssh.js';
import { workspaceFileBatchLimit } from '../../file-manager/src/shared/workspace-file-operation-types.js';
import { SessionListResponseSchema } from '../src/shared/workspace-types.js';
import { FileSessionListSchema } from '../../file-manager/src/shared/file-session-types.js';

const api = (plugin: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + plugin);

const fileManagerId = '@nexus-terminal/file-manager';

const fileManagerFixtures = ['ssh', 'credentials', 'connections', 'remote-tools', 'workspace', 'file-manager'];

test(
	'File Manager and Workspace use the same file presentation and open tabs with encoding controls',
	{ timeout: 55_000 },
	async () => {
		await using resources = new AsyncDisposableStack();
		const directory = await mkdtemp(join(tmpdir(), 'nexus-file-manager-'));
		resources.defer(() => rm(directory, { recursive: true, force: true }));
		await writeFile(join(directory, 'fixture.json'), '{\n  "project": {\n    "name": "nexus"\n  }\n}\n');
		await writeFile(
			join(directory, 'source.sql'),
			Array.from({ length: 100 }, (_, i) => 'SELECT ' + i + '; -- ' + 'long '.repeat(45)).join('\n'),
		);
		await writeFile(join(directory, 'legacy.txt'), Uint8Array.of(0x93, 0xed, 0xd9, 0xf1, 0x8f, 0xf0));
		await writeFile(join(directory, 'opaque.bin'), Uint8Array.of(0, 0xff, 0x01));
		await writeFile(join(directory, 'terminal-config'), '连接名称=Nexus\n');
		await writeFile(join(directory, 'settings.custom'), 'enabled=true\n');
		const gbkFixture = Buffer.from('d6d0cec40d0a41', 'hex');
		await writeFile(join(directory, 'explicit.gbk'), gbkFixture);
		await mkdir(join(directory, 'nested'));
		await writeFile(join(directory, 'nested', 'inside.txt'), 'nested file');
		await writeFile(join(directory, 'zz-index.md'), '[Open chapter](nested/linked%20doc.md)');
		await writeFile(join(directory, 'nested', 'linked doc.md'), '# Chapter two\n[Back to index](../zz-index.md)');
		const server = await startWorkspaceSsh(resources, directory);
		const host = await startHost(
			resources,
			'@nexus-terminal/workspace',
			fileManagerFixtures.map((name) =>
				pluginFixture(new URL('../../' + name + '/', import.meta.url), '@nexus-terminal/' + name),
			),
		);
		const credential = CredentialSchema.parse(
			await host.json(
				api('credentials') + '/credentials',
				{
					credential: {
						name: 'SSH fixture',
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
					name: 'Test files',
					type: 'ssh',
					host: 'sdk-repository.test',
					port: server.port,
					credentialId: credential.id,
				},
			},
			'POST',
			201,
		);
		const { page, origin } = await startBrowser(resources, host.origin, {
			viewport: { width: 1440, height: 900 },
			locale: 'en-US',
			colorScheme: 'light',
		});
		await page.goto(origin);
		await page.getByLabel('Username', { exact: true }).fill('owner');
		await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
		await page.getByRole('button', { name: 'Sign in', exact: true }).click();

		const launcher = (id: string) =>
			page.locator('[data-tile="@nexus-terminal/' + id + ':applications:main"]').getByRole('button');

		await launcher('file-manager').press('Enter');
		await expect(page.locator('[data-tile="@nexus-terminal/file-manager:applications:preview"]')).toHaveCount(0);
		const files = page.getByRole('region', { name: 'File Manager', exact: true });
		await files.getByRole('button', { name: 'Test files', exact: true }).click();
		await page.getByRole('button', { name: 'Trust and connect' }).click();
		await expect(files.locator('.workspace-file-row').first()).toHaveCSS('display', 'grid');
		const searchDock = files.locator('.workspace-file-status-search');
		const searchButton = searchDock.getByRole('button', { name: 'Search this folder and subfolders' });
		await searchButton.click();
		const search = searchDock.getByRole('searchbox', { name: 'Search this folder and subfolders' });
		await expect(search).toBeFocused();
		await search.fill('fixture.json');
		await expect(files.getByRole('button', { name: 'fixture.json', exact: true })).toBeVisible();
		await expect(files.getByRole('button', { name: 'nested', exact: true })).toHaveCount(0);
		await search.press('Escape');
		await expect(searchButton).toBeFocused();
		await files.getByRole('button', { name: 'explicit.gbk', exact: true }).focus();
		await page.keyboard.press('ArrowUp');
		await expect(files.getByRole('button', { name: 'nested', exact: true })).toBeFocused();
		await page.keyboard.press('Enter');
		const parent = files.getByRole('button', { name: 'Parent directory', exact: true });
		await expect(parent.locator('.workspace-file-icon')).toHaveAttribute('data-file-icon', 'parent');
		await expect(parent).toHaveText('..');
		await files.getByRole('button', { name: 'inside.txt', exact: true }).focus();
		await page.keyboard.press('ArrowUp');
		await expect(parent).toBeFocused();
		await page.keyboard.press('Enter');
		const binaryRequests: string[] = [];
		const downloads: string[] = [];
		page.on('download', (download) => downloads.push(download.suggestedFilename()));
		page.on('request', (request) => {
			const url = new URL(request.url());
			if (url.pathname.endsWith('/file') && url.searchParams.get('path') === '/opaque.bin')
				binaryRequests.push(request.method());
		});
		await files.getByRole('button', { name: 'fixture.json', exact: true }).click();
		await files.getByRole('button', { name: 'legacy.txt', exact: true }).focus();
		await page.keyboard.press('ArrowDown');
		const opaqueRow = files.getByRole('button', { name: 'opaque.bin', exact: true });
		await expect(opaqueRow).toBeFocused();
		await expect(opaqueRow).toHaveAttribute('aria-pressed', 'true');
		await page.keyboard.press('Enter');
		const opaque = page.getByRole('region', { name: 'opaque.bin', exact: true });
		const binaryNotice = 'Preview is unavailable for this binary file.';
		await expect(opaque.getByText(binaryNotice)).toBeVisible();
		assert.deepEqual(binaryRequests, ['GET']);
		assert.deepEqual(downloads, []);
		await page
			.locator('.application-window')
			.filter({ has: opaque })
			.getByRole('button', { name: 'Close application', exact: true })
			.click();
		await files.getByRole('button', { name: 'zz-index.md', exact: true }).dblclick();
		const index = page.getByRole('region', { name: 'zz-index.md', exact: true }).last();
		await index.getByRole('button', { name: 'Open chapter', exact: true }).click();
		const chapter = page.getByRole('region', { name: 'linked doc.md', exact: true }).last();
		await expect(chapter.getByRole('heading', { name: 'Chapter two' })).toBeVisible();
		await chapter.getByRole('button', { name: 'Back to index', exact: true }).click();
		await expect(index.getByRole('button', { name: 'Open chapter' })).toBeVisible();
		const previewWindow = page.locator('.application-window').filter({ has: index });
		await expect(previewWindow.getByRole('tab')).toHaveCount(2);
		await previewWindow.getByRole('button', { name: 'Minimize', exact: true }).click();
		await files.getByRole('button', { name: 'zz-index.md', exact: true }).dblclick();
		await expect(index.getByRole('button', { name: 'Open chapter' })).toBeVisible();
		await expect(previewWindow.getByRole('tab')).toHaveCount(2);
		await previewWindow.getByRole('button', { name: 'Close application', exact: true }).click();
		await files.getByRole('button', { name: 'terminal-config', exact: true }).dblclick();
		const extensionless = page.getByRole('region', { name: 'terminal-config', exact: true });
		await expect(extensionless.locator('.view-lines')).toContainText('连接名称=Nexus');
		await expect(extensionless.getByRole('combobox', { name: 'File encoding' })).toHaveText('UTF-8');
		await expect(extensionless.getByRole('combobox', { name: 'Line endings' })).toHaveText('LF');
		await page
			.locator('.application-window')
			.filter({ has: extensionless })
			.getByRole('button', { name: 'Close application', exact: true })
			.click();
		await files.getByRole('button', { name: 'fixture.json', exact: true }).dblclick();
		const json = page.getByRole('region', { name: 'fixture.json', exact: true }).last();
		await expect(json.locator('.view-lines')).toContainText('"project"');
		const footer = json.locator('.file-preview__footer');
		await expect(footer.locator('.file-preview__info')).not.toContainText('UTF-8 · LF');
		await expect(footer.getByRole('combobox', { name: 'File encoding' })).toHaveText('UTF-8');
		await expect(footer.getByRole('combobox', { name: 'Line endings' })).toHaveText('LF');
		const fileActions = footer.getByRole('button', { name: /^(Find in file|Download|Reload file|Save)$/u });
		await expect(fileActions).toHaveCount(4);
		assert.deepEqual(
			await fileActions.evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label'))),
			['Find in file', 'Download', 'Reload file', 'Save'],
		);
		const editor = json.locator('.monaco-editor');
		await expect(editor).toHaveClass(/(?:^|\s)vs(?:\s|$)/u);
		await page.emulateMedia({ colorScheme: 'dark' });
		await expect(editor).toHaveClass(/\bvs-dark\b/u);
		await page.emulateMedia({ colorScheme: 'light' });
		await expect(editor).toHaveClass(/(?:^|\s)vs(?:\s|$)/u);
		await expect(json.locator('.view-lines')).toHaveCSS('font-size', '14px');
		await json.getByRole('button', { name: 'Zoom · 100%', exact: true }).click();
		await page.getByRole('menuitem', { name: 'Zoom in', exact: true }).click();
		await expect(json.locator('.view-lines')).toHaveCSS('font-size', '15.4px');
		const fontLoaded = await page.evaluate(async () =>
			(await document.fonts.load('16px codicon')).some((font) => font.status === 'loaded'),
		);
		assert.equal(fontLoaded, true);
		await expect(json.locator('.codicon-folding-expanded').first()).toHaveCSS('opacity', '1');
		await json.locator('.codicon-folding-expanded').first().click();
		await expect(json.locator('.view-lines')).not.toContainText('"name"');
		await json.locator('.codicon-folding-collapsed').first().click();
		await expect(json.locator('.view-lines')).toContainText('"name"');
		await json.getByRole('button', { name: 'Find in file', exact: true }).click();
		const find = json.locator('.find-widget .find-part textarea');
		await expect(find).toBeFocused();
		await find.fill('project');
		await expect(json.locator('.find-widget .matchesCount')).toHaveText('1 of 1');
		await find.press('Escape');
		await json.getByRole('button', { name: 'Preview', exact: true }).click();
		await json.locator('.view-lines').click();
		await page.keyboard.insertText('read-only-check');
		await expect(json.locator('.view-lines')).not.toContainText('read-only-check');
		await page.setViewportSize({ width: 320, height: 800 });
		const more = footer.getByRole('button', { name: 'More file actions' });
		await expect(more).toBeVisible();
		await expect(footer.getByRole('combobox', { name: 'File encoding' })).toBeInViewport();
		const singleRow = await footer.evaluate((element) => {
			const [info, tools] = Array.from(element.children, (child) => child.getBoundingClientRect());
			return Math.abs(info.top + info.height / 2 - tools.top - tools.height / 2) < 1;
		});
		assert.ok(singleRow);
		await more.click();
		await expect(page.getByRole('menuitem', { name: 'Download' })).toBeVisible();
		await page.getByRole('menuitem', { name: 'Reset zoom · 110%', exact: true }).click();
		await expect(json.locator('.view-lines')).toHaveCSS('font-size', '16px');
		await more.click();
		await page.getByRole('menuitem', { name: 'Find in file' }).click();
		await expect(find).toBeFocused();
		await find.press('Escape');
		await page.setViewportSize({ width: 1440, height: 900 });
		const editorWindow = page
			.locator('.application-window')
			.filter({ has: page.getByRole('tab', { name: 'fixture.json', exact: true }) });
		await files.getByRole('button', { name: 'source.sql', exact: true }).press('Enter');
		const sql = editorWindow.getByRole('region', { name: 'source.sql', exact: true });
		await expect(sql.locator('.view-lines')).toContainText('SELECT 0;');
		await sql.locator('.view-lines').click();
		await page.keyboard.press('Control+End');
		await expect(sql.locator('.view-lines')).toContainText('SELECT 99;');

		const horizontalScroll = () =>
			sql
				.locator('.scrollbar.horizontal > .slider')
				.first()
				.evaluate((element: HTMLElement) => element.offsetLeft);

		await expect.poll(horizontalScroll).toBeGreaterThan(0);
		const previousHorizontalScroll = await horizontalScroll();
		await page.keyboard.press('Alt+ArrowLeft');
		await expect(json).toBeVisible();
		await page.keyboard.press('Alt+ArrowRight');
		await expect(sql.locator('.view-lines')).toContainText('SELECT 99;');
		await expect.poll(horizontalScroll).toBe(previousHorizontalScroll);
		await editorWindow.getByRole('button', { name: 'Editor settings', exact: true }).click();
		const editorSettings = page.getByRole('dialog', { name: 'Editor settings', exact: true });
		await editorSettings.getByRole('combobox', { name: 'Wide editor font size', exact: true }).click();
		await page.getByRole('option', { name: '18 px', exact: true }).click();
		await editorSettings.getByRole('combobox', { name: 'Narrow editor font size', exact: true }).click();
		await page.getByRole('option', { name: '17 px', exact: true }).click();
		await editorSettings.getByRole('button', { name: 'Close', exact: true }).last().click();
		await expect(sql.locator('.view-lines')).toHaveCSS('font-size', '18px');
		await page.setViewportSize({ width: 320, height: 800 });
		await expect(sql.locator('.view-lines')).toHaveCSS('font-size', '17px');
		await page.setViewportSize({ width: 1440, height: 900 });
		await editorWindow.getByRole('tab', { name: 'fixture.json', exact: true }).click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Close tabs to the right', exact: true }).click();
		await expect(sql).toHaveCount(0);
		await expect(json).toBeVisible();
		await page
			.locator('.application-window')
			.filter({ has: json })
			.getByRole('button', { name: 'Close application', exact: true })
			.click();
		await files.getByRole('button', { name: 'explicit.gbk', exact: true }).dblclick();
		const explicit = page.getByRole('region', { name: 'explicit.gbk', exact: true }).last();
		await expect(explicit.locator('.view-lines')).toContainText('中文');
		const encoding = explicit.getByRole('combobox', { name: 'File encoding' });
		const lineEndings = explicit.getByRole('combobox', { name: 'Line endings', exact: true });
		await expect(encoding).toHaveText('GBK');
		await expect(lineEndings).toHaveText('CRLF');

		const expectNotice = async (message: string) => {
			const toast = page.locator('[data-ui="toast"]').filter({ hasText: message });
			await expect(toast).toBeVisible();
			await toast.locator('.ui-toast__close').click();
		};

		const writes: { hash: string | null; body: Buffer | null }[] = [];
		let conflict = false;
		await page.route(
			(url) => /\/sessions\/[^/]+\/file$/u.test(url.pathname) && url.searchParams.get('path') === '/explicit.gbk',
			async (route) => {
				const request = route.request();
				if (request.method() !== 'PUT') return route.fallback();
				writes.push({
					hash: new URL(request.url()).searchParams.get('expectedHash'),
					body: request.postDataBuffer(),
				});
				if (conflict) {
					await route.fulfill({
						status: 409,
						json: { type: 'about:blank', status: 409, code: 'WORKSPACE_CONFLICT' },
					});
					return;
				}
				// The synthetic SFTP server does not advertise the OpenSSH atomic rename extension.
				await route.fulfill({ status: 204 });
			},
		);
		await explicit.locator('.view-lines').click();
		await page.keyboard.press('Control+End');
		await page.keyboard.insertText('中');
		const save = explicit.getByRole('button', { name: 'Save', exact: true });
		await save.click();
		await expectNotice('Saved');
		await expect(encoding).toHaveText('GBK');
		await expect(lineEndings).toHaveText('CRLF');
		const savedBytes = Buffer.from('d6d0cec40d0a41d6d0', 'hex');
		assert.deepEqual(writes, [{ hash: createHash('sha256').update(gbkFixture).digest('hex'), body: savedBytes }]);
		await lineEndings.click();
		await page.getByRole('option', { name: 'LF', exact: true }).click();
		await expect(save).toBeEnabled();
		await save.click();
		await expectNotice('Saved');
		await expect(encoding).toHaveText('GBK');
		await expect(lineEndings).toHaveText('LF');
		const savedLf = Buffer.from('d6d0cec40a41d6d0', 'hex');
		assert.deepEqual(writes[1], { hash: createHash('sha256').update(savedBytes).digest('hex'), body: savedLf });
		await lineEndings.click();
		await page.getByRole('option', { name: 'CR', exact: true }).click();
		await save.click();
		await expectNotice('Saved');
		await expect(encoding).toHaveText('GBK');
		await expect(lineEndings).toHaveText('CR');
		assert.deepEqual(writes[2], {
			hash: createHash('sha256').update(savedLf).digest('hex'),
			body: Buffer.from('d6d0cec40d41d6d0', 'hex'),
		});
		await explicit.locator('.view-lines').click();
		await page.keyboard.press('Control+End');
		await page.keyboard.insertText('😀');
		await save.click();
		await expectNotice('Some characters cannot be saved');
		await expect(encoding).toHaveText('GBK');
		await expect(lineEndings).toHaveText('CR');
		await expect(explicit.locator('.view-lines')).toContainText('😀');
		assert.equal(writes.length, 3);

		await encoding.click();
		await page.getByRole('option', { name: 'UTF-8', exact: true }).click();
		const reopen = page.getByRole('dialog', { name: 'Reopen with encoding', exact: true });
		await reopen.getByRole('button', { name: 'Cancel', exact: true }).last().click();
		await expect(explicit.locator('.view-lines')).toContainText('😀');
		await encoding.click();
		await page.getByRole('option', { name: 'UTF-8', exact: true }).click();
		await reopen.getByRole('button', { name: 'Discard changes', exact: true }).click();
		await expectNotice('Could not decode the file');
		await expect(explicit.locator('.view-lines')).toContainText('😀');
		await expect(encoding).toHaveText('GBK');
		await explicit.locator('.view-lines').click();
		await page.keyboard.press('Control+End');
		await page.keyboard.press('Backspace');
		await page.keyboard.insertText(' conflict edit');
		conflict = true;
		await save.click();
		await expectNotice('The remote file changed');
		await expect(explicit.locator('.view-lines')).toContainText('conflict edit');
		assert.equal(writes.length, 4);

		const explicitWindow = page
			.locator('.application-window')
			.filter({ has: page.getByRole('tab', { name: 'explicit.gbk', exact: true }) });
		await explicitWindow.getByRole('button', { name: 'Editor settings', exact: true }).click();
		await editorSettings.getByRole('combobox', { name: 'Tabs in new windows', exact: true }).click();
		await page.getByRole('option', { name: 'Separate by session', exact: true }).click();
		await editorSettings.getByRole('button', { name: 'Close', exact: true }).last().click();
		await launcher('workspace').press('Enter');
		const workspace = page.getByRole('region', { name: 'Remote Terminal', exact: true }).first();
		await workspace.getByRole('button', { name: 'Test files', exact: true }).click();
		await workspace.getByRole('button', { name: 'fixture.json', exact: true }).focus();
		await page.keyboard.press('ArrowDown');
		const legacyRow = workspace.getByRole('button', { name: 'legacy.txt', exact: true });
		await expect(legacyRow).toBeFocused();
		await page.keyboard.press('Enter');
		const legacy = page.getByRole('region', { name: 'legacy.txt', exact: true }).last();
		const legacyEncoding = legacy.getByRole('combobox', { name: 'File encoding' });
		await expect(legacy.locator('.view-lines')).toHaveText('擁亳忦');
		await expect(explicitWindow.getByRole('tab', { name: 'legacy.txt', exact: true })).toHaveCount(0);
		await expect(legacyEncoding).toHaveText('GB18030');
		let repeatReads = 0;
		page.on('request', (request) => {
			const url = new URL(request.url());
			if (
				request.method() === 'GET' &&
				url.pathname.endsWith('/file') &&
				url.searchParams.get('path') === '/legacy.txt'
			)
				repeatReads++;
		});
		await legacyEncoding.click();
		await page.getByRole('option', { name: 'GB18030', exact: true }).click();
		await expect(legacy.locator('.view-lines')).toHaveText('擁亳忦');
		assert.equal(repeatReads, 0);
		await workspace.getByRole('button', { name: 'settings.custom', exact: true }).press('Enter');
		const custom = page.getByRole('region', { name: 'settings.custom', exact: true });
		await expect(custom.locator('.view-lines')).toHaveText('enabled=true');
		await workspace.getByRole('button', { name: 'opaque.bin', exact: true }).press('Enter');
		await expect(opaque.getByText(binaryNotice)).toBeVisible();
		assert.deepEqual(binaryRequests, ['GET', 'GET']);
		assert.deepEqual(downloads, []);
		const requestedDownload = page.waitForEvent('download');
		await opaque.getByRole('button', { name: 'Download', exact: true }).click();
		assert.equal((await requestedDownload).suggestedFilename(), 'opaque.bin');

		const errors = collectBrowserErrors(page);
		const fileManagerTile = launcher('file-manager');
		const workspaceTile = launcher('workspace');
		await setEnabled(host, fileManagerId, false);
		await expect(fileManagerTile).toHaveCount(0);
		await expect(workspaceTile).toHaveCount(0);
		await expect(files).toHaveCount(0);
		await expect(opaque).toHaveCount(0);
		await expect(legacy).toHaveCount(0);

		await setEnabled(host, fileManagerId, true);
		await expect(fileManagerTile).toBeVisible();
		await expect(workspaceTile).toBeVisible();
		await expect(workspace).toBeVisible();
		await workspace.getByRole('button', { name: 'Test files', exact: true }).click();
		await workspace.getByRole('button', { name: 'legacy.txt', exact: true }).press('Enter');
		await expect(legacy.locator('.view-lines')).toHaveText('擁亳忦');
		await expect(legacyEncoding).toHaveText('GB18030');

		assert.deepEqual(errors, []);
	},
);

test(
	'connects to an SFTP-only server and prepares embedded files before opening the mobile panel',
	{ timeout: 55_000 },
	async () => {
		await using resources = new AsyncDisposableStack();
		const directory = await mkdtemp(join(tmpdir(), 'nexus-file-manager-sftp-'));
		resources.defer(() => rm(directory, { recursive: true, force: true }));
		const folderCount = 4096;
		await writeFile(join(directory, 'proof.txt'), 'SFTP-only fixture');
		await Promise.all(Array.from({ length: folderCount }, (_, index) => mkdir(join(directory, 'folder-' + index))));
		const sftpServer = await startWorkspaceSsh(resources, directory, { sftpOnly: true });
		const terminalServer = await startWorkspaceSsh(resources, directory);
		const identity = { username: 'fixture', password: 'fixture-only' };
		const client = new ssh2.Client();
		try {
			client.connect({ host: '127.0.0.1', port: sftpServer.port, ...identity });
			await once(client, 'ready');
			const sftp = await promisify(client.sftp.bind(client))();
			const listing = await promisify(sftp.readdir.bind(sftp))('/');
			assert.equal(listing.length, folderCount + 1);
			assert.ok(listing.some(({ filename }) => filename === 'proof.txt'));
		} finally {
			client.end();
		}
		await expect.poll(() => sftpServer.peers.size).toBe(0);

		const host = await startHost(
			resources,
			'@nexus-terminal/workspace',
			fileManagerFixtures.map((name) =>
				pluginFixture(new URL('../../' + name + '/', import.meta.url), '@nexus-terminal/' + name),
			),
		);
		const { id: credentialId } = CredentialSchema.parse(
			await host.json(
				api('credentials') + '/credentials',
				{ credential: { name: 'SSH fixture', ...identity, type: 'password' } },
				'POST',
				201,
			),
		);
		for (const [name, port] of [
			['SFTP-only files', sftpServer.port],
			['Terminal SSH', terminalServer.port],
		] as const)
			await host.json(
				api('connections') + '/connections',
				{ connection: { name, host: 'sdk-repository.test', type: 'ssh', port, credentialId } },
				'POST',
				201,
			);
		const { page, origin } = await startBrowser(resources, host.origin, {
			viewport: { width: 1440, height: 900 },
			locale: 'en-US',
		});
		const errors = collectBrowserErrors(page);
		const sockets: URL[] = [];
		let stateSocket: WebSocketRoute | undefined;
		let delayRuntime = false;
		const runtimePaused = Promise.withResolvers<void>();
		const restoreRuntime = Promise.withResolvers<void>();
		resources.defer(restoreRuntime.resolve);
		await page.routeWebSocket('**/api/state/ws', (socket) => {
			stateSocket = socket;
			const server = socket.connectToServer();
			if (!delayRuntime) return;
			server.onMessage(async (message) => {
				if (typeof message === 'string' && JSON.parse(message).topic?.name === 'plugin.runtime') {
					runtimePaused.resolve();
					await restoreRuntime.promise;
				}
				socket.send(message);
			});
		});
		const terminalModules = new Set<string>();
		const fileSessionsPath = api('file-manager') + '/sessions';
		const directoryRequests: URL[] = [];
		let fileSessionRequests = 0;
		let removeRequests = 0;
		page.on('websocket', (socket) => sockets.push(new URL(socket.url())));
		page.on('request', (request) => {
			const url = new URL(request.url());
			const path = url.pathname;
			const match = /\/(SessionPane|workspace-background|command-targets)-[^/]+\.js$/u.exec(path);
			if (match) terminalModules.add(match[1]);
			if (path === fileSessionsPath && request.method() === 'POST') fileSessionRequests++;
			if (path.startsWith(fileSessionsPath + '/') && path.endsWith('/directory')) directoryRequests.push(url);
			if (path.endsWith('/files/remove') && request.method() === 'POST') removeRequests++;
		});
		await page.goto(origin);
		await page.getByLabel('Username', { exact: true }).fill('owner');
		await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
		await page.getByRole('button', { name: 'Sign in', exact: true }).click();

		const launcher = (name: string) =>
			page.locator('[data-tile="@nexus-terminal/' + name + ':applications:main"]').getByRole('button');

		const trust = page.getByRole('button', { name: 'Trust and connect', exact: true });

		const sessions = async () =>
			SessionListResponseSchema.parse(await host.json(api('workspace') + '/sessions')).items;

		await launcher('file-manager').press('Enter');
		const files = page.getByRole('region', { name: 'File Manager', exact: true });
		await files.getByRole('button', { name: 'SFTP-only files', exact: true }).click();
		await trust.click();
		const list = files.locator('.workspace-file-list');
		const firstFolder = list.getByRole('button', { name: 'folder-0', exact: true });
		const lastFolder = list.getByRole('button', { name: 'folder-' + (folderCount - 1), exact: true });
		const proof = files.getByRole('button', { name: 'proof.txt', exact: true });
		await expect(firstFolder).toBeInViewport({ ratio: 0.9 });
		await expect(proof).toHaveCount(0);
		assert.ok((await list.locator('.workspace-file-row').count()) < 80);
		const rowHeight = (await firstFolder.boundingBox())!.height;
		assert.equal(rowHeight, 37);
		await list.dispatchEvent('wheel', { ctrlKey: true, deltaY: -90 });
		await expect.poll(async () => (await firstFolder.boundingBox())!.height).toBeGreaterThan(rowHeight);
		await list.press('Home');
		await expect(firstFolder).toBeFocused();
		await page.keyboard.press('Shift+End');
		await expect(proof).toBeFocused();
		await expect(proof).toBeInViewport({ ratio: 0.9 });
		await expect(firstFolder).toHaveCount(0);
		await expect(files.getByText(`${folderCount + 1} selected`, { exact: true })).toBeVisible();
		await page.keyboard.press('Shift+ArrowUp');
		await expect(lastFolder).toBeFocused();
		await expect(proof).toHaveAttribute('aria-pressed', 'false');
		await expect(files.getByText(`${folderCount} selected`, { exact: true })).toBeVisible();
		const previousScroll = await list.evaluate((element) => element.scrollTop);
		assert.ok(previousScroll > 1000);
		await page.keyboard.press('Enter');
		const parent = list.getByRole('button', { name: 'Parent directory', exact: true });
		await expect(parent).toBeInViewport({ ratio: 0.9 });
		await expect(list).toBeFocused();
		await page.keyboard.press('Home');
		await expect(parent).toBeFocused();
		await page.keyboard.press('Enter');
		await expect(lastFolder).toBeInViewport({ ratio: 0.9 });
		await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(previousScroll);
		await lastFolder.click({ button: 'right' });
		await expect(page.getByRole('menuitem', { name: 'Open folder', exact: true })).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(proof).toBeEnabled();
		assert.deepEqual([...terminalModules], []);
		await proof.press('Control+a');
		await expect(files.getByText(`${folderCount + 1} selected`, { exact: true })).toBeVisible();
		await proof.press('Delete');
		await expect(
			page.getByText(`Select up to ${workspaceFileBatchLimit} items for this action and try again.`, {
				exact: true,
			}),
		).toBeVisible();
		assert.equal(removeRequests, 0);
		await proof.click();
		await expect(files.getByText('1 selected', { exact: true })).toBeVisible();
		assert.deepEqual(sftpServer.terminalRequests, { pty: 0, shell: 0, exec: 0 });
		assert.equal(sftpServer.peers.size, 1);
		const [fileSession] = FileSessionListSchema.parse(await host.json(api('file-manager') + '/sessions')).items;

		const usesSocket = (id: string, resource: string) =>
			sockets.some(
				(url) =>
					url.pathname === api(resource === '/file-session' ? 'file-manager' : 'workspace') + resource &&
					url.searchParams.get('sessionId') === id,
			);

		assert.ok(usesSocket(fileSession.id, '/file-session'));
		assert.equal(usesSocket(fileSession.id, '/terminal'), false);

		await launcher('workspace').press('Enter');
		const workspace = page.getByRole('region', { name: 'Remote Terminal', exact: true });
		await page.setViewportSize({ width: 390, height: 844 });
		await expect(workspace.getByRole('button', { name: 'Terminal SSH', exact: true })).toBeVisible();
		assert.ok(stateSocket);
		delayRuntime = true;
		await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
		await stateSocket.close({ code: 4002 });
		await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')));
		await runtimePaused.promise;
		try {
			await expect(workspace.getByRole('status', { name: 'Restoring the connection service…' })).toHaveCount(0);
			await expect(workspace.getByText('The connection service is temporarily unavailable.')).toHaveCount(0);
			await workspace.getByRole('button', { name: 'Terminal SSH', exact: true }).click();
			await expect(trust).toBeVisible();
		} finally {
			restoreRuntime.resolve();
		}
		await expect.poll(() => terminalModules.has('SessionPane')).toBe(true);
		const beforeOpening = fileSessionRequests;
		const allowFileSession = Promise.withResolvers<void>();
		resources.defer(() => allowFileSession.resolve());
		await page.route(
			(url) => url.pathname === fileSessionsPath,
			async (route) => {
				if (route.request().method() === 'POST') await allowFileSession.promise;
				await route.continue();
			},
		);
		const openingFiles = page.waitForRequest(
			(request) => new URL(request.url()).pathname === fileSessionsPath && request.method() === 'POST',
		);
		await trust.click();
		await openingFiles;
		const xterm = workspace.locator('.xterm');
		await expect(xterm).toBeVisible();
		await expect(xterm).toHaveCSS('padding', '8px 10px');
		await expect(workspace.getByRole('tab', { name: 'Terminal SSH' })).toHaveAttribute(
			'aria-description',
			'Connected',
		);
		const openFiles = workspace
			.locator('.workspace-navigation')
			.getByRole('button', { name: 'Files', exact: true });
		const sheet = page.locator('.workspace-tool-sheet');
		await expect(sheet).toBeHidden();
		await openFiles.click();
		const loader = sheet.locator('.ui-loading-tiles');
		await expect(loader).toBeVisible();
		const offset = await loader.evaluate((element) => {
			const body = element.closest('.ui-dialog__body')!.getBoundingClientRect();
			const tiles = element.getBoundingClientRect();
			return [
				tiles.x + tiles.width / 2 - (body.x + body.width / 2),
				tiles.y + tiles.height / 2 - (body.y + body.height / 2),
			];
		});
		assert.ok(offset.every((distance) => Math.abs(distance) <= 2));
		const closeFiles = sheet.getByRole('button', { name: 'Close', exact: true });
		await closeFiles.click();
		await expect(sheet).toBeHidden();
		const initialDirectory = page.waitForResponse((response) => {
			const path = new URL(response.url()).pathname;
			return path.startsWith(fileSessionsPath + '/') && path.endsWith('/directory') && response.ok();
		});
		allowFileSession.resolve();
		const loadedDirectory = new URL((await initialDirectory).url());
		await openFiles.click();
		await expect(sheet.getByRole('button', { name: 'folder-0', exact: true })).toBeVisible();
		const mobileList = sheet.locator('.workspace-file-list');
		const mobileFile = mobileList.getByRole('button', { name: 'proof.txt', exact: true });
		const editor = page.locator('.application-window').filter({ has: page.locator('.file-preview-window') });
		const delayedScroll = await mobileList.evaluateHandle((element) => {
			const stop = new AbortController();
			// Opening the editor can hide the sheet before the browser dispatches a scroll event.
			element.addEventListener('scroll', (event) => event.stopImmediatePropagation(), {
				capture: true,
				signal: stop.signal,
			});
			return stop;
		});
		try {
			await mobileList.press('End');
			await expect(mobileFile).toBeFocused();
			await mobileFile.press('Enter');
			await expect(editor.getByRole('tab', { name: 'proof.txt', exact: true })).toBeVisible();
		} finally {
			await delayedScroll.evaluate((stop) => stop.abort());
			await delayedScroll.dispose();
		}
		await expect(sheet).toBeHidden();
		await editor.getByRole('button', { name: 'Close application', exact: true }).click();
		await expect(editor).toHaveCount(0);
		await expect(mobileFile).toBeInViewport({ ratio: 0.9 });
		await expect(mobileFile).toHaveAttribute('aria-pressed', 'true');
		await mobileList.press('Home');
		await closeFiles.click();
		await page.setViewportSize({ width: 1440, height: 900 });
		const embeddedList = workspace.locator('.workspace-file-list');
		const embeddedFirst = embeddedList.getByRole('button', { name: 'folder-0', exact: true });
		const embeddedLast = embeddedList.getByRole('button', { name: 'proof.txt', exact: true });
		await expect(embeddedFirst).toBeInViewport({ ratio: 0.9 });
		assert.equal((await embeddedFirst.boundingBox())!.height, 30);
		await expect(embeddedLast).toHaveCount(0);
		await embeddedList.press('End');
		await expect(embeddedLast).toBeFocused();
		await expect(embeddedLast).toBeInViewport({ ratio: 0.9 });
		assert.ok((await embeddedList.locator('.workspace-file-row').count()) < 80);
		await expect.poll(() => terminalServer.channels.length).toBe(1);
		await expect.poll(async () => (await sessions())[0]?.state).toBe('attached');
		const terminal = (await sessions())[0];
		assert.ok(terminal && usesSocket(terminal.id, '/terminal'));

		const release = page.waitForResponse(
			(response) =>
				response.request().method() === 'DELETE' &&
				new URL(response.url()).pathname === api('file-manager') + '/sessions/' + fileSession.id,
		);
		await files.getByRole('button', { name: 'Close application', exact: true }).press('Enter');
		assert.equal((await release).status(), 204);
		await expect(files).toHaveCount(0);
		await expect.poll(() => sftpServer.peers.size).toBe(0);
		assert.deepEqual(
			(await sessions()).map(({ id, state }) => ({ id, state })),
			[{ id: terminal.id, state: 'attached' }],
		);
		assert.equal(terminalServer.peers.size, 2);
		await expect(workspace.locator('.xterm')).toBeVisible();
		assert.equal(fileSessionRequests, beforeOpening + 1);
		const initialPath = loadedDirectory.searchParams.get('path');
		const initialDirectoryRequests = directoryRequests.filter((url) => {
			const path = url.searchParams.get('path');
			return url.pathname === loadedDirectory.pathname && (path === initialPath || path === '/');
		});
		assert.equal(initialDirectoryRequests.length, 1);
		const allowRelease = Promise.withResolvers<void>();
		resources.defer(allowRelease.resolve);
		let releaseRequests = 0;
		await page.route('**' + api('workspace') + '/sessions/*/release', async (route) => {
			releaseRequests++;
			await allowRelease.promise;
			await route.continue();
		});
		await workspace.getByRole('button', { name: 'Close application', exact: true }).press('Enter');
		await expect(workspace).toHaveCount(0);
		await expect.poll(() => terminalServer.peers.size).toBe(0);
		assert.deepEqual(await sessions(), []);
		assert.equal(releaseRequests, 0);

		await launcher('workspace').press('Enter');
		await workspace.getByRole('button', { name: 'Terminal SSH', exact: true }).click();
		const tab = workspace.getByRole('tab', { name: 'Terminal SSH', exact: true });
		await expect(tab).toHaveAttribute('aria-description', 'Connected');
		await tab.click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Mark for suspend', exact: true }).click();
		await expect(tab).toHaveAttribute('aria-description', 'Marked for suspend');
		await workspace.getByRole('button', { name: 'Close application', exact: true }).press('Enter');
		await expect(workspace).toHaveCount(0);
		await expect.poll(() => releaseRequests).toBe(1);
		await expect.poll(async () => (await sessions())[0]?.state).toBe('disconnected');
		allowRelease.resolve();
		await expect.poll(async () => (await sessions())[0]?.state).toBe('suspended');
		assert.ok((await sessions())[0]?.presentation);
		assert.deepEqual(errors, []);
	},
);
