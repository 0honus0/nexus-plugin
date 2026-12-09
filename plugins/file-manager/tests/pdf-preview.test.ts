import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { expect } from '@playwright/test';
import { CredentialSchema } from '../../credentials/src/shared/credentials-types.js';
import { startBrowser } from '../../test/tests/browser-session.js';
import { pluginFixture, startHost } from '../../test/tests/host.js';
import { startWorkspaceSsh } from '../../workspace/tests/fixtures/workspace-ssh.js';

const api = (plugin: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + plugin);

const redJpeg2000 = Buffer.from(
	'AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAIAAAACAAAwgHAAAAAAAPY29scgEAAAAAABAAAAC+anAyY/9P/1EALwAAAAAAIAAAACAAAAAAAAAAAAAAAQAAAAEAAAAAAAAAAAAAAwcBAQcBAQcBAf9SAAwAAAABAAYCAgAA/1wAKSJ/IH7gfuB+oHbwdvB2wG8AbwBu4GdQZ1BnaFAFUAVQR1fTV9NXYv9kABEAAUxhdmM2MS4xOS4xMDH/kAAKAAAAAAA1AAH/k9/4MBgEmj/f+DAYBziP3/gwGAc4jwAAAAAAAAAAAAAAAAAAAAAAAP/Z',
	'base64',
);

function reportPdf(pages: number, marker: string) {
	const pageId = (index: number) => 10 + index * 2;

	const imageId = pageId(pages);
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R >>',
		`<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, index) => pageId(index) + ' 0 R').join(' ')}] >>`,
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
		'<< /Type /Outlines /First 5 0 R /Last 6 0 R /Count 2 >>',
		'<< /Title (Overview) /Parent 4 0 R /Next 6 0 R /Dest [10 0 R /Fit] >>',
		`<< /Title (Later chapter) /Parent 4 0 R /Prev 5 0 R /Dest [${pageId(Math.min(8, pages - 1))} 0 R /Fit] >>`,
		'<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [8 0 R] >>',
		'<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 9 0 R /DW 1000 >>',
		'<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-250 -143 600 857] /Ascent 857 /Descent -143 /CapHeight 690 /ItalicAngle 0 /StemV 91 >>',
	];
	for (let index = 0; index < pages; index++) {
		const height = index % 2 ? 540 : 720;
		const resources = index
			? '/Resources << /Font << /F1 3 0 R >> >>'
			: `/Resources << /Font << /F1 3 0 R /F2 7 0 R >> /XObject << /Im ${imageId} 0 R >> >>`;
		const text = index === 0 || index === 2 || index === 8 ? 'needle' : 'section';
		const content =
			`BT /F1 18 Tf 48 ${height - 100} Td (${marker} ${text} ${index + 1}) Tj ET\n` +
			(index
				? ''
				: 'BT /F2 18 Tf 48 450 Td <4E2D6587> Tj ET\nq 64 0 0 64 48 510 cm /Im Do Q\n1 0 0 0 k 130 510 64 64 re f\n');
		objects.push(
			`<< /Type /Page /Parent 2 0 R ${resources} /MediaBox [0 0 480 ${height}] /Contents ${pageId(index) + 1} 0 R >>`,
			`<< /Length ${content.length} >>\nstream\n${content}endstream`,
		);
	}
	objects.push(
		`<< /Type /XObject /Subtype /Image /Width 32 /Height 32 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /JPXDecode /Length ${redJpeg2000.length} >>\nstream\n${redJpeg2000.toString('latin1')}\nendstream`,
	);
	let bytes = '%PDF-1.7\n';
	const records = ['0000000000 65535 f \n'];
	for (const [index, object] of objects.entries()) {
		records.push(bytes.length.toString().padStart(10, '0') + ' 00000 n \n');
		bytes += `${index + 1} 0 obj\n${object}\nendobj\n`;
	}
	return Buffer.from(
		bytes +
			`xref\n0 ${records.length}\n${records.join('')}trailer\n<< /Root 1 0 R /Size ${records.length} >>\nstartxref\n${bytes.length}\n%%EOF\n`,
		'latin1',
	);
}

test('PDF preview loads on demand and preserves its document position', { timeout: 85_000 }, async () => {
	await using resources = new AsyncDisposableStack();
	const directory = await mkdtemp(join(tmpdir(), 'nexus-pdf-preview-'));
	resources.defer(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, 'report.pdf'), reportPdf(80, 'Report'));
	await writeFile(join(directory, 'notes.txt'), 'Separate file');
	await writeFile(join(directory, 'invalid.pdf'), 'invalid PDF');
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
				credential: { name: 'PDF fixture', type: 'password', username: 'fixture', password: 'fixture-only' },
			},
			'POST',
			201,
		),
	);
	await host.json(
		api('connections') + '/connections',
		{
			connection: {
				name: 'PDF files',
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
	const screenshots = process.env.NEXUS_TEST_PDF_SCREENSHOTS;
	if (screenshots) await mkdir(screenshots, { recursive: true });

	async function screenshot(label: string) {
		if (screenshots) await page.screenshot({ path: join(screenshots, label + '.png'), animations: 'disabled' });
	}

	const requests: string[] = [];
	page.on('request', (request) => requests.push(request.url()));
	const browserErrors: string[] = [];
	page.on('pageerror', (error) => browserErrors.push(error.message));
	await page.goto(origin);
	await page.getByLabel('Username', { exact: true }).fill('owner');
	await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await page.locator('[data-tile="@nexus-terminal/file-manager:applications:main"]').getByRole('button').click();
	const files = page.getByRole('region', { name: 'File Manager', exact: true });
	await files.getByRole('button', { name: 'PDF files', exact: true }).click();
	await page.getByRole('button', { name: 'Trust and connect' }).click();
	const row = files.getByRole('button', { name: 'report.pdf', exact: true });
	await expect(row).toBeVisible();
	const pdfWorker = /\/pdf\.wasm\.worker\.mjs$/u;
	assert.ok(!requests.some((url) => pdfWorker.test(url) || /PdfPreview-|pdf-assets\//u.test(url)));

	const workerOpened = page.waitForEvent('worker', (candidate) => pdfWorker.test(candidate.url()));
	const cmapLoaded = page.waitForResponse((response) => response.url().endsWith('/UniGB-UCS2-H.bcmap'));
	const decoderLoaded = page.waitForResponse((response) => response.url().endsWith('/wasm/openjpeg.wasm'));
	await row.dblclick();
	const worker = await workerOpened;
	assert.equal(new URL(worker.url()).origin, origin);
	const preview = page.getByRole('region', { name: 'report.pdf', exact: true });
	const outline = preview.getByRole('button', { name: 'Document outline', exact: true });
	const pages = preview.getByRole('region', { name: 'PDF pages', exact: true });
	const pageInput = preview.getByRole('spinbutton', { name: 'Page number', exact: true });
	const zoom = preview.getByRole('button', { name: /^Zoom · /u });
	await expect(pages.locator('canvas').first()).toBeVisible();
	assert.equal((await cmapLoaded).status(), 200);
	assert.equal((await decoderLoaded).status(), 200);
	await expect(pages.getByText('中文', { exact: true })).toHaveCount(1);
	await expect
		.poll(() =>
			pages
				.locator('[data-page-number="1"] canvas')
				.first()
				.evaluate((element) => {
					const canvas = element as HTMLCanvasElement;
					const context = canvas.getContext('2d');
					if (!context) return false;
					const red = context.getImageData(canvas.width / 6, canvas.height * 0.25, 1, 1).data;
					const cyan = context.getImageData(canvas.width / 3, canvas.height * 0.25, 1, 1).data;
					return (
						red[0] > 180 && red[1] < 70 && red[2] < 70 && cyan[0] < 110 && cyan[1] > 110 && cyan[2] > 150
					);
				}),
		)
		.toBe(true);
	await expect(outline).toHaveAttribute('aria-expanded', 'true');
	await expect(pageInput).toHaveValue('1');

	const pointOnFirstPage = () =>
		pages.evaluate((element) => {
			const viewport = element.getBoundingClientRect();
			const firstPage = element.querySelector('[data-page-number="1"]')!.getBoundingClientRect();
			return (viewport.top + viewport.height / 2 - firstPage.top) / firstPage.height;
		});

	await preview.evaluate((element: HTMLElement) => (element.style.transform = 'translate(46px, 32px) scale(.8, .7)'));
	try {
		const point = await pointOnFirstPage();
		await pages.evaluate((element) => {
			const bounds = element.getBoundingClientRect();
			element.dispatchEvent(
				new WheelEvent('wheel', {
					ctrlKey: true,
					deltaY: -60,
					cancelable: true,
					clientX: bounds.left + bounds.width / 2,
					clientY: bounds.top + bounds.height / 2,
				}),
			);
		});
		await expect.poll(pointOnFirstPage).toBeCloseTo(point, 2);
	} finally {
		await preview.evaluate((element: HTMLElement) => element.style.removeProperty('transform'));
	}
	await zoom.click();
	await page.getByRole('menuitem', { name: 'Fit width', exact: true }).click();

	await page.keyboard.press('Control+f');
	const search = preview.getByRole('search');
	const query = search.getByRole('textbox', { name: 'Find in file', exact: true });
	await expect(query).toBeFocused();
	await query.fill('needle');
	await expect(search.getByRole('status')).toHaveText('1 / 3');
	await expect(pages.locator('.highlight.selected')).toBeVisible();
	await query.press('Enter');
	await expect(search.getByRole('status')).toHaveText('2 / 3');
	await expect(pageInput).toHaveValue('3');
	await query.press('Shift+Enter');
	await expect(search.getByRole('status')).toHaveText('1 / 3');
	await query.press('Escape');
	await expect(search).toHaveCount(0);
	await expect(pages.locator('.highlight.selected')).toHaveCount(0);

	await preview.getByRole('button', { name: 'Later chapter', exact: true }).click();
	await expect(pageInput).toHaveValue('9');
	await expect(preview.getByRole('button', { name: 'Later chapter', exact: true })).toHaveAttribute(
		'aria-current',
		'location',
	);
	await pageInput.fill('42');
	await pageInput.press('Enter');
	await expect(pageInput).toHaveValue('42');
	await expect(pages.locator('[data-page-number="42"] canvas')).toBeVisible();
	await screenshot('1280-pdf');

	const previewWindow = page.locator('.application-window').filter({ has: preview });

	const scrollTop = () => pages.evaluate((element) => element.scrollTop);

	const scrollBefore = await scrollTop();
	await previewWindow.getByRole('button', { name: 'Minimize', exact: true }).click();
	await files.getByRole('button', { name: 'notes.txt', exact: true }).dblclick();
	await expect(preview).toBeHidden();
	await page.getByRole('tab', { name: 'report.pdf', exact: true }).click();
	await expect(preview).toBeVisible();
	await expect.poll(scrollTop).toBe(scrollBefore);
	await expect(pageInput).toHaveValue('42');
	assert.equal(requests.filter((url) => new URL(url).searchParams.get('path') === '/report.pdf').length, 1);

	const workerClosed = worker.waitForEvent('close');
	await writeFile(join(directory, 'report.pdf'), reportPdf(50, 'Updated'));
	await preview.getByRole('button', { name: 'Reload file', exact: true }).click();
	await workerClosed;
	await expect(pageInput).toHaveValue('42');
	await expect(pages.getByText('Updated section 42', { exact: true })).toHaveCount(1);
	await expect.poll(() => pages.locator('canvas').count()).toBeLessThan(15);

	await page.setViewportSize({ width: 390, height: 844 });
	await expect(outline).toHaveAttribute('aria-expanded', 'false');
	await outline.click();
	await expect(preview.getByRole('complementary', { name: 'Document outline', exact: true })).toBeVisible();
	await screenshot('390-pdf-outline');
	await preview.getByRole('button', { name: 'Later chapter', exact: true }).click();
	await expect(outline).toHaveAttribute('aria-expanded', 'false');
	await expect(pageInput).toHaveValue('9');
	await zoom.click();
	await page.getByRole('menuitem', { name: 'Actual size', exact: true }).click();
	await expect(zoom).toHaveAccessibleName('Zoom · 100%');
	await expect
		.poll(() => pages.evaluate((element) => element.scrollWidth - element.clientWidth))
		.toBeGreaterThan(100);
	await pages.evaluate((element) => (element.scrollLeft = 120));
	await expect.poll(() => pages.evaluate((element) => element.scrollLeft)).toBe(120);
	await screenshot('390-pdf-zoomed');
	await zoom.click();
	await page.getByRole('menuitem', { name: 'Fit width', exact: true }).click();
	await expect.poll(() => pages.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
	await screenshot('390-pdf');

	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
	try {
		const viewport = await pages.boundingBox();
		assert.ok(viewport);
		const x = Math.round(viewport.x + viewport.width / 2);
		const y = Math.round(viewport.y + viewport.height / 2);

		const contacts = (distance: number) => [
			{ x: x - distance, y, id: 1 },
			{ x: x + distance, y, id: 2 },
		];

		const width = () => pages.locator('[data-page-number="9"]').evaluate((element) => element.clientWidth);

		const fittedWidth = await width();
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: contacts(30) });
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: contacts(72) });
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: contacts(130) });
		await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		await expect.poll(width).toBeGreaterThan(fittedWidth);
		await expect(pageInput).toHaveValue('9');
		await screenshot('390-pdf-pinch');
	} finally {
		await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
		await cdp.detach();
	}

	await page.setViewportSize({ width: 1280, height: 900 });
	await expect(outline).toHaveAttribute('aria-expanded', 'true');
	await previewWindow.getByRole('button', { name: 'Close application', exact: true }).click();
	await expect(preview).toHaveCount(0);
	await expect.poll(() => page.workers().filter((candidate) => pdfWorker.test(candidate.url())).length).toBe(0);
	await files.getByRole('button', { name: 'invalid.pdf', exact: true }).dblclick();
	const invalid = page.getByRole('region', { name: 'invalid.pdf', exact: true });
	await expect(invalid.getByText('The file could not be previewed.')).toBeVisible();
	await expect(invalid.getByRole('button', { name: 'Download', exact: true })).toBeVisible();
	assert.deepEqual(browserErrors, []);
});
