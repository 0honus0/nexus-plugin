import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { expect } from '@playwright/test';
import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';
import { read, utils, write } from 'xlsx';
import { CredentialSchema } from '../../credentials/src/shared/credentials-types.js';
import { startBrowser } from '../../test/tests/browser-session.js';
import { pluginFixture, startHost } from '../../test/tests/host.js';
import { startWorkspaceSsh } from '../../workspace/tests/fixtures/workspace-ssh.js';

const relationship = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

async function officeFixtures(directory: string) {
	const docx = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
	const parts = {
		'[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
			<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
			<Default Extension="png" ContentType="image/png"/>
			<Default Extension="html" ContentType="text/html"/>
			<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
		</Types>`,
		'_rels/.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
			<Relationship Id="main" Type="${relationship}/officeDocument" Target="word/document.xml"/>
		</Relationships>`,
		'word/_rels/document.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
			<Relationship Id="link" Type="${relationship}/hyperlink" Target="https://office-preview.invalid/link" TargetMode="External"/>
			<Relationship Id="chunk" Type="${relationship}/aFChunk" Target="embedded.html"/>
			<Relationship Id="image" Type="${relationship}/image" Target="media/pixel.png"/>
		</Relationships>`,
		'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${relationship}">
			<w:body>
				<w:p><w:r><w:t>First document page</w:t></w:r></w:p>
				<w:p><w:hyperlink r:id="link"><w:r><w:t>External link text</w:t></w:r></w:hyperlink></w:p>
				<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
					<wp:extent cx="914400" cy="914400"/>
					<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData>
						<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="image"/></pic:blipFill><pic:spPr><a:xfrm><a:ext cx="914400" cy="914400"/></a:xfrm></pic:spPr></pic:pic>
					</a:graphicData></a:graphic>
				</wp:inline></w:drawing></w:r></w:p>
				<w:altChunk r:id="chunk"/>
				<w:p><w:r><w:lastRenderedPageBreak/><w:t>Second document</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve"> page</w:t></w:r></w:p>
				<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720"/></w:sectPr>
			</w:body>
		</w:document>`,
		'word/embedded.html': '<p>Embedded HTML preview marker</p><img src="https://office-preview.invalid/chunk"/>',
	};
	for (const [path, xml] of Object.entries(parts)) await docx.add(path, new TextReader(xml));
	await docx.add(
		'word/media/pixel.png',
		new Uint8ArrayReader(
			Buffer.from(
				'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/h1cAAAAASUVORK5CYII=',
				'base64',
			),
		),
	);
	const document = await docx.close();
	await writeFile(join(directory, 'report.docx'), document);
	await writeFile(join(directory, 'companion.docx'), document);
	const large = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
	await large.add('word/document.xml', new TextReader(' '.repeat(8 * 1024 * 1024 + 1)));
	await writeFile(join(directory, 'over-budget.docx'), await large.close());
	const workbook = utils.book_new();
	utils.book_append_sheet(
		workbook,
		utils.aoa_to_sheet(
			Array.from({ length: 61 }, (_, row) => [
				'Record ' + (row + 1),
				row + 1000,
				...Array.from({ length: 25 }, (_, col) => {
					if (row === 0 && col === 0) return 'Search target First';
					if (row === 55 && col === 23) return 'Search target East';
					return 'Column ' + (col + 3);
				}),
			]),
		),
		'Overview',
	);
	utils.book_append_sheet(workbook, utils.aoa_to_sheet([['Details marker', 42], ['Search target West']]), 'Details');
	utils.book_append_sheet(workbook, utils.aoa_to_sheet([]), 'Empty');
	await writeFile(
		join(directory, 'workbook.xlsx'),
		write(workbook, { bookType: 'xlsx', type: 'buffer', compression: true }),
	);
	await writeFile(join(directory, 'legacy.xls'), write(workbook, { bookType: 'biff8', type: 'buffer' }));
	await writeFile(join(directory, 'invalid.docx'), 'preview fixture with invalid office contents');
	await writeFile(join(directory, 'invalid.xlsx'), 'looks,like,a,CSV');
	await writeFile(join(directory, 'notes.md'), '# Markdown marker\n');
	await writeFile(
		join(directory, 'rows.csv'),
		[
			'Name,Amount',
			'Preview marker,25',
			...Array.from({ length: 53 }, (_, row) => `CSV ${row + 1},${row}`),
			['Preview marker again', '80', ...Array<string>(16_998).fill('')].join(','),
		].join('\n'),
	);
}

const api = (plugin: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + plugin);

test(
	'Office previews load separately, remain read-only, and keep navigation inside the window',
	{ timeout: 90_000 },
	async () => {
		await using resources = new AsyncDisposableStack();
		const directory = await mkdtemp(join(tmpdir(), 'nexus-office-preview-'));
		resources.defer(() => rm(directory, { recursive: true, force: true }));
		await officeFixtures(directory);
		const server = await startWorkspaceSsh(resources, directory);
		const host = await startHost(resources, '@nexus-terminal/file-manager', [
			...['ssh', 'credentials', 'connections', 'remote-tools'].map((name) =>
				pluginFixture(new URL('../../' + name + '/', import.meta.url), '@nexus-terminal/' + name),
			),
			pluginFixture(new URL('../', import.meta.url), '@nexus-terminal/file-manager'),
		]);
		const credential = CredentialSchema.parse(
			await host.json(
				api('credentials') + '/credentials',
				{
					credential: {
						name: 'Office fixture',
						type: 'password',
						username: 'fixture',
						password: 'fixture-only',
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
					name: 'Office files',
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
			viewport: { width: 1280, height: 900 },
			locale: 'en-US',
		});
		const screenshots = process.env.NEXUS_TEST_OFFICE_SCREENSHOTS;
		if (screenshots) await mkdir(screenshots, { recursive: true });

		async function screenshot(label: string) {
			if (screenshots) await page.screenshot({ path: join(screenshots, label + '.png'), animations: 'disabled' });
		}

		const requests: string[] = [];
		page.on('request', (request) => requests.push(request.url()));
		await page.goto(origin);
		await page.getByLabel('Username', { exact: true }).fill('owner');
		await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
		await page.getByRole('button', { name: 'Sign in', exact: true }).click();
		await page.locator('[data-tile="@nexus-terminal/file-manager:applications:main"]').getByRole('button').click();
		const files = page.getByRole('region', { name: 'File Manager', exact: true });
		await files.getByRole('button', { name: 'Office files', exact: true }).click();
		await page.getByRole('button', { name: 'Trust and connect' }).click();

		async function open(name: string) {
			await files.getByRole('button', { name, exact: true }).dblclick();
			return page.getByRole('region', { name, exact: true });
		}

		async function close(name: string) {
			const preview = page.getByRole('region', { name, exact: true });
			await page
				.locator('.application-window')
				.filter({ has: preview })
				.getByRole('button', { name: 'Close application', exact: true })
				.click();
			await expect(preview).toHaveCount(0);
		}

		await expect(files.getByRole('button', { name: 'report.docx', exact: true })).toBeVisible();
		assert.equal(
			requests.some((url) => /(?:docx-preview|SpreadsheetPreview|spreadsheet-preview\.worker)-/u.test(url)),
			false,
		);
		const word = await open('report.docx');
		const iframe = word.locator('iframe');
		const document = iframe.contentFrame();
		const documentRoot = document.locator('html');

		const horizontalOverflow = () => documentRoot.evaluate((el) => el.scrollWidth - el.clientWidth);

		const documentScale = () =>
			document.locator('.docx-wrapper').evaluate((el) => Number(getComputedStyle(el).zoom));

		await expect(document.getByText('First document page')).toBeVisible();
		await expect(iframe).toHaveAttribute('sandbox', 'allow-same-origin');
		await expect(document.locator('section.docx')).toHaveCount(2);
		await expect(document.getByText('Second document page')).toBeVisible();
		await expect(document.locator('a')).not.toHaveAttribute('href');
		await expect(document.locator('iframe')).toHaveCount(0);
		await expect(document.getByText('Embedded HTML preview marker')).toHaveCount(0);
		await expect(document.locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/u);
		await expect(
			word.getByRole('button', { name: 'File location · sdk-repository.test', exact: true }),
		).toBeVisible();
		await expect(word.getByText('Read only', { exact: true })).toHaveCount(0);
		await expect(word.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
		assert.equal(
			requests.some((url) => /(?:SpreadsheetPreview|spreadsheet-preview\.worker)-/u.test(url)),
			false,
		);
		await expect.poll(horizontalOverflow).toBeLessThanOrEqual(1);
		await document.getByText('First document page').click();
		await page.keyboard.press('Control+f');
		const wordSearch = word.getByRole('textbox', { name: 'Find in file' });
		await expect(wordSearch).toBeFocused();
		await wordSearch.fill('DOCUMENT PAGE');
		const wordResults = word.getByRole('search').getByRole('status');
		await expect(wordResults).toHaveText('1 / 2');
		const wordMatch = document.locator('mark[data-active]');
		await expect(wordMatch).toHaveText('document page');
		await wordSearch.press('Enter');
		await expect(wordResults).toHaveText('2 / 2');
		await expect(wordMatch).toHaveCount(2);
		assert.equal((await wordMatch.allTextContents()).join(''), 'document page');
		await expect.poll(() => documentRoot.evaluate((el) => el.scrollTop)).toBeGreaterThan(500);
		await wordSearch.press('Shift+Enter');
		await expect(wordResults).toHaveText('1 / 2');
		await wordSearch.fill('absent term');
		await expect(wordResults).toHaveText('No matches');
		await wordSearch.press('Escape');
		await expect(wordSearch).toHaveCount(0);
		await expect(document.locator('mark')).toHaveCount(0);
		await screenshot('1280-docx');
		await word.getByRole('button', { name: 'Zoom · Fit', exact: true }).click();
		await page.getByRole('menuitem', { name: 'Zoom in', exact: true }).click();
		await expect(word.getByRole('button', { name: 'Zoom · 110%', exact: true })).toBeVisible();

		await page
			.locator('.application-window')
			.filter({ has: word })
			.getByRole('button', { name: 'Minimize', exact: true })
			.click();
		const companion = await open('companion.docx');
		await expect(companion.getByRole('button', { name: 'Zoom · Fit', exact: true })).toBeVisible();
		await page.setViewportSize({ width: 390, height: 844 });
		await page.getByRole('tab', { name: 'report.docx', exact: true }).click();
		await expect.poll(documentScale).toBeCloseTo(1.1);
		await page.keyboard.press('Control+f');
		await expect(wordSearch).toBeFocused();
		await expect(companion.getByRole('textbox', { name: 'Find in file' })).toHaveCount(0);
		await wordSearch.fill('second');
		await expect(wordResults).toHaveText('1 / 1');
		await screenshot('390-docx-search');
		await word.getByRole('button', { name: 'Close search' }).click();
		await expect.poll(horizontalOverflow).toBeGreaterThan(100);
		await documentRoot.evaluate((el) => (el.scrollLeft = 150));
		await expect.poll(() => documentRoot.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
		await screenshot('390-docx-zoomed');
		const zoom = word.getByRole('button', { name: /^Zoom · /u });
		await zoom.click();
		await page.getByRole('menuitem', { name: 'Fit', exact: true }).click();
		await expect.poll(documentScale).toBeLessThan(0.5);
		await expect.poll(horizontalOverflow).toBeLessThanOrEqual(1);
		await expect.poll(() => documentRoot.evaluate((el) => el.scrollLeft)).toBe(0);
		await screenshot('390-docx');

		await page.setViewportSize({ width: 320, height: 800 });
		await expect.poll(documentScale).toBeLessThan(0.4);
		await expect.poll(horizontalOverflow).toBeLessThanOrEqual(1);
		await screenshot('320-docx');
		await zoom.click();
		await page.getByRole('menuitem', { name: 'Zoom in', exact: true }).click();
		await expect.poll(horizontalOverflow).toBeGreaterThan(0);
		await zoom.click();
		await page.getByRole('menuitem', { name: 'Actual size', exact: true }).click();
		await expect.poll(documentScale).toBe(1);
		await zoom.click();
		await page.getByRole('menuitem', { name: 'Fit', exact: true }).click();
		await expect.poll(horizontalOverflow).toBeLessThanOrEqual(1);
		await documentRoot.evaluate((el) => (el.scrollTop = 600));

		const scrollTop = () => documentRoot.evaluate((el) => el.scrollTop);

		await expect.poll(scrollTop).toBeGreaterThan(0);
		const previousScrollTop = await scrollTop();
		await page.getByRole('tab', { name: 'companion.docx', exact: true }).click();
		await expect(companion).toBeVisible();
		await expect(word).toBeHidden();
		await page.getByRole('tab', { name: 'report.docx', exact: true }).click();
		await expect.poll(scrollTop).toBe(previousScrollTop);
		await expect(document.locator('section.docx')).toHaveCount(2);
		await close('report.docx');
		await expect.poll(() => page.frames().filter((frame) => frame.url() === 'about:srcdoc')).toHaveLength(0);

		await page.setViewportSize({ width: 1280, height: 900 });
		const workbookWorker = page.waitForEvent('worker', (worker) =>
			worker.url().includes('spreadsheet-preview.worker'),
		);
		const spreadsheet = await open('workbook.xlsx');
		const viewport = spreadsheet.getByRole('region', { name: 'Overview', exact: true });
		await expect(viewport.getByText('Record 1', { exact: true })).toBeVisible();
		await expect(viewport.locator('tbody tr')).toHaveCount(50);
		await expect(viewport.locator('thead th')).toHaveCount(24);
		await expect(viewport.locator('tbody [data-first-row]')).toHaveCount(1);
		await screenshot('1280-xlsx');
		await page.setViewportSize({ width: 320, height: 800 });
		await screenshot('320-xlsx');
		await expect.poll(() => viewport.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeGreaterThan(100);
		await viewport.focus();
		await viewport.press('ArrowRight');
		await expect.poll(() => viewport.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
		await viewport.press('PageDown');
		await expect(viewport.getByText('Record 51', { exact: true })).toBeVisible();
		await expect(viewport.locator('tbody tr')).toHaveCount(11);
		await expect(viewport.locator('tbody [data-first-row]')).toHaveCount(0);
		await spreadsheet.getByRole('button', { name: 'Next columns', exact: true }).click();
		await expect(viewport.locator('thead th')).toHaveCount(3);
		await page.keyboard.press('Control+f');
		const sheetSearch = spreadsheet.getByRole('textbox', { name: 'Find in file' });
		await expect(sheetSearch).toBeFocused();
		const sheetResults = spreadsheet.getByRole('search').getByRole('status');
		const activeCell = spreadsheet.locator('[data-active-match]');
		await sheetSearch.fill('search target');
		await expect(sheetResults).toHaveText('1 / 3');
		await expect(activeCell).toHaveText('Search target First');
		await sheetSearch.press('Enter');
		await expect(sheetResults).toHaveText('2 / 3');
		await expect.poll(() => sheetResults.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(24);
		await expect(activeCell).toHaveText('Search target East');
		await expect.poll(() => viewport.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
		await screenshot('320-xlsx-search');
		await expect(viewport.locator('tbody tr')).toHaveCount(11);
		await expect(viewport.locator('thead th')).toHaveCount(3);
		await sheetSearch.press('Enter');
		await expect(sheetResults).toHaveText('3 / 3');
		await expect(activeCell).toHaveText('Search target West');
		await expect(spreadsheet.getByRole('region', { name: 'Details' })).toBeVisible();
		await spreadsheet.getByRole('button', { name: 'Previous match' }).click();
		await expect(activeCell).toHaveText('Search target East');
		await sheetSearch.fill('search target first');
		await sheetSearch.fill('nonexistent');
		await expect(sheetResults).toHaveText('No matches');
		await sheetSearch.press('Escape');
		await expect(sheetSearch).toHaveCount(0);
		await expect(activeCell).toHaveCount(0);

		const reloadSheet = async () => {
			await spreadsheet.getByRole('button', { name: 'More file actions' }).click();
			await page.getByRole('menuitem', { name: 'Reload file' }).click();
		};

		const terminated = (await workbookWorker).waitForEvent('close');
		await reloadSheet();
		await terminated;
		await expect(viewport.getByText('Search target East')).toBeVisible();
		await expect(viewport.locator('tbody tr')).toHaveCount(11);
		await expect(viewport.locator('thead th')).toHaveCount(3);

		const settings = () => spreadsheet.getByRole('button', { name: 'Spreadsheet settings' }).click();

		await settings();
		await page.getByRole('spinbutton', { name: 'Rows per page' }).fill('20');
		await page.getByRole('spinbutton', { name: 'Maximum columns' }).fill('24');
		await page.getByRole('button', { name: 'Apply' }).click();
		await expect(viewport.locator('tbody tr')).toHaveCount(20);
		await expect(viewport.locator('thead th')).toHaveCount(24);
		await expect(spreadsheet.getByText('Showing and searching the first 24 of 27 columns.')).toBeVisible();
		await spreadsheet.getByRole('button', { name: 'Find in file', exact: true }).click();
		await sheetSearch.fill('Search target East');
		await expect(sheetResults).toHaveText('No matches');
		await sheetSearch.press('Escape');
		const worksheet = spreadsheet.getByRole('combobox', { name: 'Worksheet' });
		await worksheet.click();
		await page.getByRole('option', { name: 'Details', exact: true }).click();
		await expect(spreadsheet.getByText('Details marker')).toBeVisible();
		await expect(spreadsheet.getByRole('group', { name: 'Rows', exact: true })).toHaveCount(0);
		const workbookPath = join(directory, 'workbook.xlsx');
		const changed = read(await readFile(workbookPath), { type: 'buffer' });
		changed.SheetNames = ['Details', 'Overview', 'Empty'];
		utils.sheet_add_aoa(changed.Sheets.Details, [['Refreshed details marker']]);
		await writeFile(workbookPath, write(changed, { bookType: 'xlsx', type: 'buffer', compression: true }));
		await reloadSheet();
		await expect(
			spreadsheet.getByRole('region', { name: 'Details' }).getByText('Refreshed details marker'),
		).toBeVisible();
		await settings();
		await expect(page.getByRole('spinbutton', { name: 'Rows per page' })).toHaveValue('20');
		await expect(page.getByRole('spinbutton', { name: 'Maximum columns' })).toHaveValue('24');
		await page
			.getByRole('dialog', { name: 'Spreadsheet settings' })
			.getByRole('button', { name: 'Cancel', exact: true })
			.last()
			.click();
		await worksheet.click();
		await page.getByRole('option', { name: 'Empty', exact: true }).click();
		await expect(spreadsheet.getByText('This worksheet is empty.')).toBeVisible();
		await expect(spreadsheet.getByRole('combobox', { name: 'File encoding' })).toHaveCount(0);
		await close('workbook.xlsx');

		const legacy = await open('legacy.xls');
		await expect(legacy.getByText('Record 1', { exact: true })).toBeVisible();
		await screenshot('320-xls');
		await close('legacy.xls');
		for (const name of ['invalid.docx', 'invalid.xlsx']) {
			const error = await open(name);
			await expect(error.getByText('This Office file could not be previewed.')).toBeVisible();
			await expect(error.getByRole('button', { name: 'Reload file' })).toBeVisible();
			const download = page.waitForEvent('download');
			await error.getByRole('button', { name: 'Download', exact: true }).click();
			assert.equal((await download).suggestedFilename(), name);
			await screenshot('320-' + name.replace('.', '-'));
			await close(name);
		}
		const large = await open('over-budget.docx');
		await expect(large.getByText('This file is too large to preview.')).toBeVisible();
		await large.getByRole('button', { name: 'More file actions' }).click();
		await expect(page.getByRole('menuitem', { name: 'Download' })).toBeVisible();
		await page.keyboard.press('Escape');
		await close('over-budget.docx');
		assert.equal(
			requests.some((url) => url.includes('office-preview.invalid')),
			false,
		);

		await page.setViewportSize({ width: 1280, height: 900 });
		const markdown = await open('notes.md');
		await expect(markdown.getByRole('heading', { name: 'Markdown marker' })).toBeVisible();
		await expect(markdown.locator('.monaco-editor')).toHaveCount(0);
		await close('notes.md');
		const csv = await open('rows.csv');
		await expect(csv.getByRole('cell', { name: 'Preview marker' })).toBeVisible();
		await expect(csv.getByText('Showing and searching the first 24 of 17000 columns.')).toBeVisible();
		await expect(csv.locator('.monaco-editor')).toHaveCount(0);
		await csv.getByRole('button', { name: 'Find in file' }).click();
		const csvSearch = csv.getByRole('textbox', { name: 'Find in file' });
		await csvSearch.fill('preview marker');
		const csvResults = csv.getByRole('search').getByRole('status');
		await expect(csvResults).toHaveText('1 / 2');
		await csvSearch.press('Enter');
		await expect(csvResults).toHaveText('2 / 2');
		await expect(csv.locator('[data-active-match]')).toHaveText('Preview marker again');
		await expect(csv.locator('tbody tr')).toHaveCount(16);
		await csvSearch.press('Escape');
		await csv.getByRole('button', { name: 'Reload file' }).click();
		await expect(csv.getByRole('cell', { name: 'Preview marker again' })).toBeVisible();
		assert.equal(
			requests.some((url) => /\/(?:CodeEditor|editor\.api|editor\.worker)-/u.test(url)),
			false,
		);
		await close('rows.csv');

		await open('notes.md');
		await markdown.getByRole('button', { name: 'Edit', exact: true }).click();
		const editor = markdown.locator('.view-lines');
		await expect(editor).toContainText('Markdown marker');
		await editor.click();
		await page.keyboard.press('Control+End');
		await page.keyboard.insertText('Draft');
		await markdown.getByRole('button', { name: 'Preview', exact: true }).click();
		await expect(markdown.locator('.file-preview__markdown').getByText('Draft', { exact: true })).toBeVisible();
		await markdown.getByRole('button', { name: 'Edit', exact: true }).click();
		await editor.click();
		await page.keyboard.press('Control+z');
		await expect(editor).not.toContainText('Draft');
	},
);
