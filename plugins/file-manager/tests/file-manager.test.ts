import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { expect } from '@playwright/test';
import ssh2 from 'ssh2';
import { CredentialSchema } from '../../credentials/src/shared/credentials-types.js';
import { collectBrowserErrors, extendPluginActivation } from '../../test/tests/browser-checks.js';
import { startBrowser } from '../../test/tests/browser-session.js';
import { pluginFixture, setEnabled, startHost } from '../../test/tests/host.js';
import { startWorkspaceSsh } from '../../workspace/tests/fixtures/workspace-ssh.js';
import { workspaceFileBatchLimit } from '../../workspace/src/shared/workspace-file-operation-types.js';
import { SessionListResponseSchema } from '../../workspace/src/shared/workspace-types.js';
import { decodeText, encodeText, UnrepresentableTextError } from '../src/browser/text-encoding.js';
import { applyLineEndings, isDirty, openText } from '../src/browser/preview-document.js';
import { previewFormat } from '../src/browser/preview-formats.js';

const api = (plugin: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + plugin);

const fileManagerId = '@nexus-terminal/file-manager';

const fileManagerFixtures = ['ssh', 'credentials', 'connections', 'remote-tools', 'workspace', 'file-manager'];

test('encoded text preserves Unicode signatures and automatically opens legacy text', async () => {
	const text = '路径：文件 ✨\r\nsecond line';
	for (const encoding of ['utf-8', 'utf-16le', 'utf-16be'] as const) {
		const bytes = await encodeText(text, encoding, true);
		assert.deepEqual(await decodeText(bytes.buffer, 'auto'), { text, encoding, bom: true });
	}
	const gbk = Uint8Array.of(0xd6, 0xd0, 0xce, 0xc4).buffer;
	assert.deepEqual(await decodeText(gbk, 'auto'), { text: '中文', encoding: 'gb18030', bom: false });
	assert.equal((await decodeText(gbk, 'gb18030')).text, '中文');
	await assert.rejects(decodeText(gbk, 'utf-8'));
	const misdetectedGbk = Uint8Array.of(0x93, 0xed, 0xd9, 0xf1, 0x8f, 0xf0).buffer;
	await assert.rejects(decodeText(misdetectedGbk, 'shift_jis'));
	assert.deepEqual(await decodeText(misdetectedGbk, 'auto'), { text: '擁亳忦', encoding: 'gb18030', bom: false });
	for (const encoding of ['utf-16le', 'utf-16be'] as const) {
		const text = 'hello 日本語\r\nend';
		const bytes = await encodeText(text, encoding, false);
		assert.deepEqual(await decodeText(bytes.buffer, 'auto'), { text, encoding, bom: false });
	}
	await assert.rejects(decodeText(Uint8Array.of(0, 1, 2).buffer, 'auto'), /Binary file/);
});

test('write back uses the selected codec and rejects lossy substitutions', async () => {
	for (const [encoding, text, hex] of [
		['gbk', '中文', 'd6d0cec4'],
		['gb18030', '中文', 'd6d0cec4'],
		['big5', '中文', 'a4a4a4e5'],
		['shift_jis', '日本', '93fa967b'],
		['euc-jp', '日本', 'c6fccbdc'],
		['euc-kr', '한국', 'c7d1b1b9'],
		['iso-8859-1', '\u0080é', '80e9'],
		['iso-8859-15', '€', 'a4'],
		['windows-1252', 'café €', '636166e92080'],
		['windows-1251', 'Привет', 'cff0e8e2e5f2'],
		['tis-620', 'ไทย', 'e4b7c2'],
	] as const) {
		const bytes = await encodeText(text, encoding, false);
		assert.equal(Buffer.from(bytes).toString('hex'), hex);
		assert.equal((await decodeText(bytes.buffer, encoding)).text, text);
	}
	const supplementary = await encodeText('中文😀', 'gb18030', false);
	assert.equal((await decodeText(supplementary.buffer, 'gb18030')).text, '中文😀');
	await assert.rejects(encodeText('中文😀', 'gbk', false), UnrepresentableTextError);
	await assert.rejects(encodeText('中文', 'windows-1252', false), UnrepresentableTextError);
});

test('detects editor syntax and tracks explicit line conversions without changing the original bytes', async () => {
	const source = 'one\r\ntwo\nthree\r';
	const bytes = new TextEncoder().encode(source);
	const text = openText(await decodeText(bytes.buffer, 'auto'), bytes.buffer);
	assert.equal(text.lineEnding, 'mixed');
	assert.equal(text.draft, 'one\ntwo\nthree\n');
	assert.equal(isDirty({ text }), false);
	assert.equal(applyLineEndings(text.draft, text.lineEnding, text.mixedLineEndings), source);
	text.lineEnding = '\r';
	assert.equal(isDirty({ text }), true);
	assert.equal(applyLineEndings(text.draft, text.lineEnding, text.mixedLineEndings), 'one\rtwo\rthree\r');
	text.lineEnding = 'mixed';
	assert.equal(isDirty({ text }), false);
	for (const [name, language] of [
		['Dockerfile', 'dockerfile'],
		['main.c', 'cpp'],
		['data.sql', 'sql'],
		['startup.sh', 'shell'],
		['style.scss', 'scss'],
		['module.tsx', 'typescript'],
		['unknown.extension', 'text'],
	]) {
		assert.equal(previewFormat(name).kind, 'text');
		assert.equal((previewFormat(name) as { language?: string }).language, language);
	}
});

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
			fileManagerId,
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
		await extendPluginActivation(
			page,
			fileManagerId,
			`
				const { defineComponent, h, shallowRef } = await import('vue');
				const list = defineComponent({
					inheritAttrs: false,
					props: ['entries', 'selectedPaths'],
					emits: ['select', 'enter'],
					setup(props, { emit, slots, expose }) {
						const viewport = shallowRef(null);
						expose({
							get viewport() { return viewport.value; },
							focusEntry(index) { viewport.value?.children[index]?.focus(); },
							scrollToOffset(offset) { if (viewport.value) viewport.value.scrollTop = offset; },
						});
						return () => h('div', { ref: viewport, 'data-testid': 'file-presentation-probe', tabindex: 0 }, props.entries.map((entry) =>
							h('button', {
								key: entry.path,
								type: 'button',
								'data-file-path': entry.path,
								'aria-label': entry.name,
								'aria-pressed': props.selectedPaths.has(entry.path),
								onClick: (event) => emit('select', entry, event),
								onKeydown: (event) => { if (event.key === 'Enter') emit('enter', entry, event); },
							}, slots.icon?.({ entry }) ?? entry.name),
						));
					},
				});
				const cancel = context.use({ workspace: ['@nexus-terminal/workspace', 'fileManager'] }, ({ plugin, onDispose }) => {
					const presentation = {
						list,
						open: () => false,
					};
					const first = plugin.workspace.registerFilePresentation(presentation);
					const last = plugin.workspace.registerFilePresentation(presentation);
					first.unregister();
					first.unregister();
					document.documentElement.dataset.filePresentationProbe = 'ready';
					onDispose(() => {
						last.unregister();
						delete document.documentElement.dataset.filePresentationProbe;
					});
				});
				window.addEventListener('cancel-file-presentation-probe', cancel, { once: true, signal: context.signal });
			`,
		);
		const html = page.locator('html');

		async function releasePresentationProbe() {
			await expect(html).toHaveAttribute('data-file-presentation-probe', 'ready');
			await page.evaluate(() => window.dispatchEvent(new Event('cancel-file-presentation-probe')));
			await expect(html).not.toHaveAttribute('data-file-presentation-probe');
		}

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
		const probe = files.getByTestId('file-presentation-probe');
		await expect(probe).toHaveCount(1);
		await probe.getByRole('button', { name: 'explicit.gbk', exact: true }).focus();
		await page.keyboard.press('ArrowUp');
		const probeFolder = probe.getByRole('button', { name: 'nested', exact: true });
		await expect(probeFolder).toBeFocused();
		await expect(probeFolder).toHaveAttribute('aria-pressed', 'true');
		await releasePresentationProbe();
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
		await expect(extensionless.locator('.file-preview__info')).toHaveText('UTF-8 · LF');
		await page
			.locator('.application-window')
			.filter({ has: extensionless })
			.getByRole('button', { name: 'Close application', exact: true })
			.click();
		await files.getByRole('button', { name: 'fixture.json', exact: true }).dblclick();
		const json = page.getByRole('region', { name: 'fixture.json', exact: true }).last();
		await expect(json.locator('.view-lines')).toContainText('"project"');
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
		const footer = json.locator('.file-preview__footer');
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
		await expect(explicit.getByRole('combobox', { name: 'File encoding' })).toHaveText('GBK');
		const encodingInfo = explicit.locator('.file-preview__info');
		await expect(encodingInfo).toHaveText('GBK · CRLF');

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
		await expect(encodingInfo).toHaveText('GBK · CRLF');
		const savedBytes = Buffer.from('d6d0cec40d0a41d6d0', 'hex');
		assert.deepEqual(writes, [{ hash: createHash('sha256').update(gbkFixture).digest('hex'), body: savedBytes }]);
		const lineEndings = explicit.getByRole('combobox', { name: 'Line endings', exact: true });
		await lineEndings.click();
		await page.getByRole('option', { name: 'LF', exact: true }).click();
		await expect(save).toBeEnabled();
		await save.click();
		await expectNotice('Saved');
		await expect(encodingInfo).toHaveText('GBK · LF');
		const savedLf = Buffer.from('d6d0cec40a41d6d0', 'hex');
		assert.deepEqual(writes[1], { hash: createHash('sha256').update(savedBytes).digest('hex'), body: savedLf });
		await lineEndings.click();
		await page.getByRole('option', { name: 'CR', exact: true }).click();
		await save.click();
		await expectNotice('Saved');
		await expect(encodingInfo).toHaveText('GBK · CR');
		assert.deepEqual(writes[2], {
			hash: createHash('sha256').update(savedLf).digest('hex'),
			body: Buffer.from('d6d0cec40d41d6d0', 'hex'),
		});
		await explicit.locator('.view-lines').click();
		await page.keyboard.press('Control+End');
		await page.keyboard.insertText('😀');
		await save.click();
		await expectNotice('Some characters cannot be saved');
		await expect(encodingInfo).toHaveText('GBK · CR');
		await expect(explicit.locator('.view-lines')).toContainText('😀');
		assert.equal(writes.length, 3);

		const encoding = explicit.getByRole('combobox', { name: 'File encoding' });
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
		const workspace = page.getByRole('region', { name: 'Workspace', exact: true }).first();
		await workspace.getByRole('button', { name: 'Test files', exact: true }).click();
		await workspace.getByRole('button', { name: 'fixture.json', exact: true }).focus();
		await page.keyboard.press('ArrowDown');
		const legacyRow = workspace.getByRole('button', { name: 'legacy.txt', exact: true });
		await expect(legacyRow).toBeFocused();
		await page.keyboard.press('Enter');
		const legacy = page.getByRole('region', { name: 'legacy.txt', exact: true }).last();
		await expect(legacy.locator('.view-lines')).toHaveText('擁亳忦');
		await expect(explicitWindow.getByRole('tab', { name: 'legacy.txt', exact: true })).toHaveCount(0);
		await expect(legacy.locator('.file-preview__info')).toContainText('GB18030');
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
		await legacy.getByRole('combobox', { name: 'File encoding' }).click();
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
		const workspaceWindow = await workspace.elementHandle();
		const fileManagerTile = launcher('file-manager');
		const openPreview = page.getByRole('menuitem', { name: 'Open file', exact: true });
		await setEnabled(host, fileManagerId, false);
		await expect(fileManagerTile).toHaveCount(0);
		await expect(files).toHaveCount(0);
		await expect(opaque).toHaveCount(0);
		await expect(legacy).toHaveCount(0);
		assert.equal(await workspaceWindow.evaluate((element) => element.isConnected), true);
		await legacyRow.click({ button: 'right' });
		await expect(page.getByRole('menuitem', { name: 'Download file', exact: true })).toBeVisible();
		await expect(openPreview).toHaveCount(0);
		await page.keyboard.press('Escape');

		await setEnabled(host, fileManagerId, true);
		await expect(fileManagerTile).toBeVisible();
		await expect(workspace.getByTestId('file-presentation-probe')).toHaveCount(1);
		await releasePresentationProbe();
		await legacyRow.click({ button: 'right' });
		await openPreview.click();
		await expect(legacy.locator('.view-lines')).toHaveText('擁亳忦');
		await expect(legacy.locator('.file-preview__info')).toContainText('GB18030');
		assert.equal(await workspaceWindow.evaluate((element) => element.isConnected), true);
		assert.deepEqual(errors, []);
	},
);

test(
	'connects to an SFTP-only server and releases the file window without detaching a terminal',
	{ timeout: 45_000 },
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
			fileManagerId,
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
		const terminalModules = new Set<string>();
		let removeRequests = 0;
		page.on('websocket', (socket) => sockets.push(new URL(socket.url())));
		page.on('request', (request) => {
			const path = new URL(request.url()).pathname;
			const match = /\/(SessionPane|workspace-background|command-targets)-[^/]+\.js$/u.exec(path);
			if (match) terminalModules.add(match[1]);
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
		const [fileSession] = await sessions();
		assert.equal(fileSession.mode, 'files');
		assert.equal(fileSession.state, 'attached');

		const usesSocket = (id: string, resource: string) =>
			sockets.some(
				(url) => url.pathname === api('workspace') + resource && url.searchParams.get('sessionId') === id,
			);

		assert.ok(usesSocket(fileSession.id, '/file-session'));
		assert.equal(usesSocket(fileSession.id, '/terminal'), false);

		await launcher('workspace').press('Enter');
		const workspace = page.getByRole('region', { name: 'Workspace', exact: true });
		await workspace.getByRole('button', { name: 'Terminal SSH', exact: true }).click();
		await expect(trust).toBeVisible();
		await expect.poll(() => terminalModules.has('SessionPane')).toBe(true);
		await trust.click();
		await expect(workspace.locator('.xterm')).toBeVisible();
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
		await expect
			.poll(async () => (await sessions()).find((session) => session.mode === 'terminal')?.state)
			.toBe('attached');
		const terminal = (await sessions()).find((session) => session.mode === 'terminal');
		assert.ok(terminal && usesSocket(terminal.id, '/terminal'));

		const release = page.waitForResponse(
			(response) =>
				response.request().method() === 'POST' &&
				new URL(response.url()).pathname === api('workspace') + '/sessions/' + fileSession.id + '/release',
		);
		await files.getByRole('button', { name: 'Close application', exact: true }).press('Enter');
		assert.equal((await release).status(), 204);
		await expect(files).toHaveCount(0);
		await expect.poll(() => sftpServer.peers.size).toBe(0);
		assert.deepEqual(
			(await sessions()).map(({ id, state }) => ({ id, state })),
			[{ id: terminal.id, state: 'attached' }],
		);
		assert.equal(terminalServer.peers.size, 1);
		await expect(workspace.locator('.xterm')).toBeVisible();
		assert.deepEqual(errors, []);
	},
);
