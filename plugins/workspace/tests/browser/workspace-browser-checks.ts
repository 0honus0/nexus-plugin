import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, type Locator, type Page } from '@playwright/test';
import type { ServerChannel } from 'ssh2';
import type { startHost } from '../../../test/tests/host.js';
import { BackgroundSnapshotSchema } from '../../src/shared/workspace-background-types.js';
import { WorkspaceLayoutResponseSchema } from '../../src/shared/workspace-layout-types.js';
import { dockSizes, dockStructure } from '../../src/browser/presentation/dock-layout.js';
import { WorkspacePathHistorySchema } from '../../../file-manager/src/shared/workspace-path-history-types.js';
import { TransferTaskSchema } from '../../../file-manager/src/shared/workspace-transfer-types.js';
import { SessionListResponseSchema } from '../../src/shared/workspace-types.js';

type Host = Awaited<ReturnType<typeof startHost>>;

const base = '/api/plugins/' + encodeURIComponent('@nexus-terminal/workspace');
const fileBase = '/api/plugins/' + encodeURIComponent('@nexus-terminal/file-manager');

async function exported(page: Page, trigger: Locator, filename: string) {
	// CDP Chrome runs on another OS; Playwright's runner-side artifact directory
	// is unavailable there. Verify the actual Blob and download event instead.
	if (process.env.NEXUS_TEST_CDP) {
		await page.evaluate(() => {
			const create = URL.createObjectURL;
			const capture = {
				content: Promise.resolve(''),

				restore: () => {
					URL.createObjectURL = create;
				},
			};
			URL.createObjectURL = (value) => {
				if (value instanceof Blob) capture.content = value.text();
				return create.call(URL, value);
			};
			Object.assign(window, { __nexusExportCapture: capture });
		});
		try {
			const event = page.waitForEvent('download');
			await trigger.click();
			expect((await event).suggestedFilename()).toBe(filename);
			return await page.evaluate(
				() =>
					(window as unknown as { __nexusExportCapture: { content: Promise<string> } }).__nexusExportCapture
						.content,
			);
		} finally {
			await page.evaluate(() => {
				const target = window as unknown as { __nexusExportCapture?: { restore(): void } };
				target.__nexusExportCapture?.restore();
				delete target.__nexusExportCapture;
			});
		}
	}
	const event = page.waitForEvent('download');
	await trigger.click();
	const download = await event;
	expect(download.suggestedFilename()).toBe(filename);
	const directory = await mkdtemp(join(tmpdir(), 'nexus-download-'));
	try {
		const file = join(directory, 'download');
		await download.saveAs(file);
		return await readFile(file, 'utf8');
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

export async function verifyPredictiveEcho(page: Page, workspace: Locator, shell: ServerChannel): Promise<void> {
	const terminal = workspace.locator('.workspace-terminal:visible');
	const rows = terminal.locator('.xterm-rows');
	const input = terminal.locator('.xterm-helper-textarea');
	const preview = terminal.locator('.workspace-terminal-echo');
	const trigger = workspace.getByRole('button', { name: 'Terminal connection status', exact: true });
	const tooltip = page.getByRole('tooltip').filter({ hasText: 'Predictive echo:' });
	let received = '';

	function track(data: Buffer) {
		received += data.toString();
	}

	shell.on('data', track);
	try {
		shell.write('\x1b[?1h\x1b=\r\necho-fixture$ ');
		await expect(rows).toContainText('echo-fixture$');
		await trigger.hover();
		await expect(tooltip).toContainText('Predictive echo: Auto · Off');

		await input.press('l');
		await expect.poll(() => received).toBe('l');
		await delay(155);
		shell.write('l');
		await expect(rows).toContainText('echo-fixture$ l');

		await input.press('s');
		await expect.poll(() => received).toBe('ls');
		await delay(155);
		// Zsh can redraw the previous character together with the newly typed one.
		shell.write('\x08\x1b[32mls\x1b[0m');
		await expect(rows).toContainText('echo-fixture$ ls');
		await trigger.hover();
		await expect(tooltip).toContainText('Predictive echo: Auto · On');

		await input.press('x');
		await expect.poll(() => received).toBe('lsx');
		await expect(preview).toHaveText('x');
		await input.press('Enter');
		await expect.poll(() => received).toBe('lsx\r');
		await expect(preview).toBeHidden();
		await delay(155);
		shell.write('x\r\n' + 'output\r\n'.repeat(120) + 'echo-after-scroll$ ');
		await expect(rows).toContainText('echo-after-scroll$');
		await trigger.hover();
		await expect(tooltip).toContainText('Predictive echo: Auto · On');
	} finally {
		shell.off('data', track);
		shell.write('\x1b[?1l\x1b>\r\n');
	}
}

export async function verifyWorkspaceAppearance(page: Page, workspace: Locator, host: Host): Promise<void> {
	const connectionStatus = workspace.getByRole('button', { name: 'Terminal connection status', exact: true });
	const sessionOptions = workspace.getByRole('button', { name: 'Session options', exact: true });
	await connectionStatus.hover();
	const status = page.getByRole('tooltip').filter({ hasText: 'Predictive echo:' });
	await expect(status).toContainText(/Client to deployment host: \d[\d,]* ms/u);
	await expect(status).toContainText(/Deployment host to SSH server: \d[\d,]* ms/u);
	await expect(status).toContainText(/Predictive echo: (?:Enabled|Inactive|Auto · (?:On|Off))/u);
	await status.hover();
	await expect(status).toContainText(/Deployment host to SSH server: \d[\d,]* ms/u);
	await sessionOptions.click();
	await expect(status).toBeHidden();
	await page.getByRole('menuitem', { name: 'Terminal settings', exact: true }).click();
	const settings = page.getByRole('dialog', { name: 'Terminal settings', exact: true });
	const terminal = workspace.locator('.workspace-terminal-frame');
	await settings.getByRole('tab', { name: 'General', exact: true }).click();
	await expect(settings.getByRole('combobox', { name: 'Predictive echo', exact: true })).toHaveCSS('width', '88px');
	const colorsTab = settings.getByRole('tab', { name: 'Colors', exact: true });
	await expect(colorsTab).toHaveCSS('font-size', '13px');
	await settings.evaluate((element) => element.style.setProperty('--ui-dialog-width', '360px'));
	const tabs = settings.getByRole('tab');
	await expect(tabs).toHaveCount(4);
	for (const tab of await tabs.all()) {
		await expect(tab).toHaveCSS('font-size', '0px');
		await expect(tab.locator('svg')).toBeVisible();
	}
	await colorsTab.click();
	await expect(colorsTab).toHaveAttribute('aria-selected', 'true');
	await settings.evaluate((element) => element.style.removeProperty('--ui-dialog-width'));
	await expect(colorsTab).toHaveCSS('font-size', '13px');
	const colors = settings.locator('.workspace-theme-panel');
	await expect(colors.getByRole('textbox', { name: 'Search themes', exact: true })).not.toHaveAttribute(
		'placeholder',
	);
	await expect(colors.locator('.workspace-theme-card')).toHaveCount(403);
	await colors.getByRole('button', { name: 'Apply theme · Dracula', exact: true }).click();
	await expect(terminal).toHaveCSS('background-color', 'rgb(40, 42, 54)');

	await colors.locator('input[type=file]').setInputFiles({
		name: 'Browser audit.json',
		mimeType: 'application/json',
		buffer: Buffer.from(
			JSON.stringify({ name: 'Browser audit', colors: { background: '#102030', foreground: '#eef4ff' } }),
		),
	});
	const custom = colors.locator('.workspace-theme-card').filter({ hasText: 'Browser audit' });
	await custom.getByRole('button', { name: 'Apply theme · Browser audit', exact: true }).click();
	await expect(terminal).toHaveCSS('background-color', 'rgb(16, 32, 48)');
	expect(
		JSON.parse(
			await exported(
				page,
				custom.getByRole('button', { name: 'Export theme', exact: true }),
				'terminal-theme.json',
			),
		),
	).toMatchObject({
		name: 'Browser audit',
		colors: { background: '#102030', foreground: '#eef4ff' },
	});

	await custom.getByRole('button', { name: 'Delete · Browser audit', exact: true }).click();
	await expect(custom).toHaveCount(0);
	await expect
		.poll(
			async () => (await host.json(base + '/catalog')) as { themes: unknown[]; preferences: { theme: unknown } },
		)
		.toMatchObject({ themes: [], preferences: { theme: null } });

	await settings.getByRole('tab', { name: 'Background', exact: true }).click();
	await expect(settings.getByRole('button', { name: /Apply background · /u })).toHaveCount(20);
	const stopPreset = settings.getByRole('button', { name: 'Stop using preset', exact: true });
	await expect(stopPreset).toHaveCount(0);
	await settings.getByRole('button', { name: 'Apply background · Ribbons', exact: true }).click();
	await expect(terminal.locator('iframe.workspace-background-frame')).toHaveAttribute('sandbox', 'allow-scripts');
	await stopPreset.click();
	await expect(stopPreset).toHaveCount(0);
	await expect(terminal.locator('iframe.workspace-background-frame')).toHaveCount(0);
	await expect(terminal.locator('.workspace-background-image')).toBeVisible();
	await expect
		.poll(async () => BackgroundSnapshotSchema.parse(await host.json(base + '/appearance')).settings.preset)
		.toBeNull();
	const html = '<div>Browser audit background</div>';
	await settings.locator('input[type=file][accept*=".html"]').setInputFiles({
		name: 'Browser audit.html',
		mimeType: 'text/html',
		buffer: Buffer.from(html),
	});
	const editor = page.getByRole('dialog', { name: 'New background', exact: true });
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(editor).toHaveCount(0);
	await settings.getByRole('button', { name: 'Apply background · Browser audit', exact: true }).click();
	await expect(
		terminal.frameLocator('iframe.workspace-background-frame').getByText('Browser audit background'),
	).toBeVisible();
	await expect
		.poll(async () => BackgroundSnapshotSchema.parse(await host.json(base + '/appearance')).settings.enabled)
		.toBe(true);
	expect(
		await exported(
			page,
			settings.getByRole('button', { name: 'Export background · Browser audit', exact: true }),
			'terminal-background.html',
		),
	).toBe(html);
	await settings.getByRole('button', { name: 'Delete · Browser audit', exact: true }).click();
	await expect(settings.getByRole('button', { name: 'Apply background · Browser audit', exact: true })).toHaveCount(
		0,
	);
	await expect
		.poll(async () => BackgroundSnapshotSchema.parse(await host.json(base + '/appearance')))
		.toMatchObject({ presets: [], settings: { preset: null } });
	const releaseUpload = Promise.withResolvers<void>();
	await page.route(
		'**/appearance/image',
		async (route) => {
			await releaseUpload.promise;
			await route.continue();
		},
		{ times: 1 },
	);
	const uploadImage = settings.getByRole('button', { name: 'Upload image', exact: true });
	try {
		await settings.locator('input[type=file][accept*="image/png"]').setInputFiles({
			name: 'qa.png',
			mimeType: 'image/png',
			buffer: Buffer.from(
				'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
				'base64',
			),
		});
		await expect(uploadImage).toHaveAttribute('data-loading-animation', 'spinner');
		await expect(uploadImage.locator('.ui-button__spinner')).toBeVisible();
	} finally {
		releaseUpload.resolve();
	}
	await expect
		.poll(async () => BackgroundSnapshotSchema.parse(await host.json(base + '/appearance')).image)
		.not.toBeNull();
	await expect(uploadImage).toBeEnabled();
	const slider = settings.getByRole('slider', { name: 'Overlay', exact: true });
	await slider.scrollIntoViewIfNeeded();
	const thumb = (await slider.boundingBox())!;
	const track = (await settings.locator('.workspace-background-opacity-track').boundingBox())!;
	const preview = page.locator('.workspace-background-opacity[data-previewing]');
	const modalOverlay = page.locator('.ui-dialog-overlay:has(+ .workspace-tool-sheet)');

	const readOverlay = async () =>
		BackgroundSnapshotSchema.parse(await host.json(base + '/appearance')).settings.overlay;

	const before = await readOverlay();
	await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
	await page.mouse.down();
	try {
		await expect(preview).toBeVisible();
		await expect(modalOverlay).toHaveCSS('backdrop-filter', 'none');
		await page.mouse.move(track.x + track.width * 0.8, thumb.y + thumb.height / 2, { steps: 8 });
		await expect
			.poll(() =>
				terminal.locator('.workspace-background-overlay').evaluate((element) => Number(element.style.opacity)),
			)
			.not.toBe(before);
		expect(await readOverlay()).toBe(before);
	} finally {
		await page.mouse.up();
	}
	await expect(preview).toHaveCount(0);
	await expect(settings.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
	await expect.poll(readOverlay).not.toBe(before);
	await settings.getByRole('button', { name: 'Remove image', exact: true }).click();
	await expect
		.poll(async () => BackgroundSnapshotSchema.parse(await host.json(base + '/appearance')).image)
		.toBeNull();
	await settings.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(settings).toHaveCount(0);
}

export async function verifyQuickCommands(page: Page, workspace: Locator, host: Host, received: () => string) {
	const panel = workspace.locator('.workspace-quick-commands');
	await expect(panel).toBeVisible();
	await panel.getByRole('button', { name: 'New command', exact: true }).click();
	const editor = page.getByRole('dialog', { name: 'Edit quick command', exact: true });
	await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
	await editor.getByRole('textbox', { name: 'Name', exact: true }).fill('QA greeting');
	await editor.getByRole('textbox', { name: 'Command', exact: true }).fill('echo ${greeting}');
	await editor.getByRole('textbox', { name: 'Tags', exact: true }).fill('QA');
	await editor.getByRole('textbox', { name: 'greeting', exact: true }).fill('default');
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(editor).toHaveCount(0);
	const row = panel.getByRole('button', { name: 'Run · QA greeting', exact: true });
	await expect(row).toBeVisible();
	await panel.getByRole('button', { name: 'Show names', exact: true }).click();
	await expect(row).toHaveText('QA greeting');
	await panel.getByRole('button', { name: 'Expand search', exact: true }).click();
	const search = panel.getByRole('searchbox', { name: 'Search names, commands or tags', exact: true });
	await search.fill('not-present');
	await expect(row).toHaveCount(0);
	await search.fill('greeting');
	await expect(row).toBeVisible();
	await search.press('ArrowDown');
	await search.press('Enter');
	const run = page.getByRole('dialog', { name: 'QA greeting', exact: true });
	await expect(run.locator('.workspace-command-preview')).toHaveText('echo default');
	const before = received();
	await run.getByRole('contentinfo').getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(run).toHaveCount(0);
	expect(received()).toBe(before);
	await row.click();
	await run.getByRole('textbox', { name: 'greeting', exact: true }).fill('qa-verified');
	await expect(run.locator('.workspace-command-preview')).toHaveText('echo qa-verified');
	await run.getByRole('button', { name: 'Run', exact: true }).click();
	await expect(run).toHaveCount(0);
	await expect.poll(received).toContain('echo qa-verified');
	await expect
		.poll(
			async () =>
				((await host.json(base + '/catalog')) as { commands: { name: string; usageCount: number }[] }).commands,
		)
		.toEqual([expect.objectContaining({ name: 'QA greeting', usageCount: 1 })]);
	await panel.getByRole('button', { name: 'Sort · Name', exact: true }).click();
	await expect(row).toContainText('Runs 1');
	await panel.getByRole('button', { name: 'Sort · Most used', exact: true }).click();
	await expect(row.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/u);
	await panel.getByRole('button', { name: 'Sort · Recently used', exact: true }).click();
	await panel.getByRole('button', { name: 'Command actions · QA greeting', exact: true }).click();
	await expect(page.getByRole('menuitem', { name: 'Copy command', exact: true })).toBeVisible();
	await page.keyboard.press('Escape');
	await row.click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
	await editor.getByRole('textbox', { name: 'Name', exact: true }).fill('QA edited greeting');
	await editor.getByRole('button', { name: 'Save', exact: true }).click();
	const edited = panel.getByRole('button', { name: 'Run · QA edited greeting', exact: true });
	await expect(edited).toBeVisible();
	await edited.click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
	const remove = page.getByRole('dialog', { name: 'Delete command', exact: true });
	const deleted = page.waitForResponse(
		(response) =>
			response.request().method() === 'DELETE' && new URL(response.url()).pathname.includes('/catalog/commands/'),
	);
	await remove.getByRole('contentinfo').getByRole('button', { name: 'Delete', exact: true }).click();
	const deletion = await deleted;
	expect(deletion.status(), await deletion.text()).toBe(200);
	expect(new URL(deletion.url()).searchParams.get('version')).toBe('2');
	await expect(remove).toHaveCount(0);
	await expect(edited).toHaveCount(0);
	await expect
		.poll(async () => ((await host.json(base + '/catalog')) as { commands: unknown[] }).commands)
		.toEqual([]);
}

export async function verifyWorkspacePanels(page: Page, workspace: Locator, host: Host): Promise<void> {
	const status = workspace.locator('.workspace-status-panel');
	await expect(status).toContainText('Server status');
	await expect(status.locator('.metric-row')).toHaveCount(5);
	const metricTrack = status.locator('.metric-track').first();
	const paint = await metricTrack.evaluate((track) => {
		const surface = track.closest<HTMLElement>('.status-surface')!;
		// The development host serves native theme CSS beside the already-built plugin stylesheet.
		surface.style.setProperty('--lightningcss-light', 'initial');
		surface.style.setProperty('--lightningcss-dark', 'initial');
		try {
			return {
				track: getComputedStyle(track).backgroundColor,
				fill: getComputedStyle(track.querySelector('i')!).backgroundImage,
				label: getComputedStyle(track.querySelector('.metric-track-label')!).color,
			};
		} finally {
			surface.style.removeProperty('--lightningcss-light');
			surface.style.removeProperty('--lightningcss-dark');
		}
	});
	expect(paint.track).not.toBe('rgba(0, 0, 0, 0)');
	expect(paint.fill).not.toBe('none');
	expect(paint.label).not.toBe('rgba(0, 0, 0, 0)');
	const originalStyle = await status.evaluate((element) => {
		const previous = { width: element.style.width, height: element.style.height };
		element.style.width = '250px';
		element.style.height = '310px';
		return previous;
	});
	await expect(metricTrack).toBeVisible();
	const gaps = await status.locator('.metric-row:not(.network-row)').evaluateAll((rows) =>
		rows.map((row) => {
			const header = row.querySelector('.metric-topline')!.getBoundingClientRect();
			const track = row.querySelector('.metric-track')!.getBoundingClientRect();
			return track.top - header.bottom;
		}),
	);
	for (const gap of gaps) expect(gap).toBeCloseTo(9, 0);
	await status.evaluate((element) => {
		element.style.height = '240px';
	});
	await expect(metricTrack).toBeVisible();
	await status.evaluate((element) => {
		element.style.width = '200px';
	});
	await expect(metricTrack).toBeVisible();

	const statusViewport = workspace.locator('.workspace-status-viewport');
	for (let index = 0; index < 2; index++)
		await statusViewport.dispatchEvent('wheel', { ctrlKey: true, deltaY: -250 });
	await expect(status).toHaveAttribute('data-status-scale', '1.60');
	await status.evaluate((element) => {
		Object.assign(element.style, { width: '184px', height: '260px' });
	});
	await expect(metricTrack).toBeVisible();
	await status.evaluate((element) => {
		Object.assign(element.style, { width: '500px', height: '205px' });
	});
	await expect(metricTrack).toBeHidden();
	await status.evaluate((element) => {
		Object.assign(element.style, { width: '112px', height: '240px' });
	});
	await expect(metricTrack).toBeVisible();
	await expect(status.locator('.metric-icon').first()).toBeHidden();
	for (let index = 0; index < 2; index++) await statusViewport.dispatchEvent('wheel', { ctrlKey: true, deltaY: 250 });
	await expect(status).toHaveAttribute('data-status-scale', '1.00');
	await status.evaluate((element, styles) => Object.assign(element.style, styles), originalStyle);
	await status.locator('.metric-row').first().click();
	const canvas = status.locator('canvas');
	await expect(status.locator('.status-history-chart')).toHaveAttribute('data-visible-start', /^[1-9]\d*$/u);
	await canvas.hover();
	const sample = page.locator('.status-history-tooltip');
	await expect(sample).toBeVisible();
	await sample.hover();
	await expect(sample).toBeVisible();
	await page.mouse.move(1, 1);
	await expect(sample).toBeHidden();
	await status.getByRole('button', { name: 'Close history', exact: true }).click();

	const layout = workspace.getByRole('button', { name: 'Session options', exact: true });
	await layout.click();
	await page.getByRole('menuitem', { name: 'Edit layout', exact: true }).click();
	await expect(workspace.locator('.dv-full-width-single-tab .workspace-pane-grip').first()).toBeVisible();
	await expect(workspace.locator('.workspace-pane-grip').filter({ hasText: 'Terminal' })).toBeVisible();
	await expect(workspace.locator('.workspace-layout-edit-bar')).toContainText('Drag handles to rearrange');
	await expect(page.locator('html[data-ui-motion="reduced"]')).toHaveCSS('transform', 'none');
	const terminalGrip = workspace.locator('.workspace-pane-grip').filter({ hasText: 'Terminal' });
	await expect(terminalGrip).toBeInViewport();
	const preview = workspace.locator('.dv-drop-target-selection:visible');
	const panes = workspace.locator('.workspace-dock-anchor');

	// Compare topology, not transient pixel sizes: editor activation also reflows pane minima.
	const geometry = () =>
		panes.evaluateAll((elements) => {
			const rects = elements
				.map((element) => ({ id: element.getAttribute('data-pane')!, rect: element.getBoundingClientRect() }))
				.sort((a, b) => a.id.localeCompare(b.id));
			return rects.flatMap((a, index) =>
				rects
					.slice(index + 1)
					.map((b) => [a.id, b.id, Math.sign(a.rect.x - b.rect.x), Math.sign(a.rect.y - b.rect.y)]),
			);
		});

	const original = await geometry();
	for (const [pane, fraction] of [
		['terminal', 0.1],
		['files', 0.5],
	] as const) {
		const source = (await terminalGrip.boundingBox())!;
		const target = (await workspace.locator(`.workspace-dock-anchor[data-pane="${pane}"]`).boundingBox())!;
		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		try {
			await page.mouse.move(target.x + target.width * fraction, target.y + target.height / 2, { steps: 25 });
			await expect(preview).toHaveCount(0);
		} finally {
			await page.mouse.up();
		}
		await expect.poll(geometry).toEqual(original);
	}
	const statusGrip = workspace.locator('.workspace-pane-grip').filter({ hasText: 'Server status' });
	const commandsGrip = workspace.locator('.workspace-pane-grip').filter({ hasText: 'Quick commands' });
	const statusGripBounds = (await statusGrip.boundingBox())!;
	const commandsGripBounds = (await commandsGrip.boundingBox())!;
	const statusIsAbove = statusGripBounds.y < commandsGripBounds.y;
	const dragStart = statusIsAbove ? statusGripBounds : commandsGripBounds;
	const targetGrip = statusIsAbove ? commandsGrip : statusGrip;
	const targetGripBounds = (await targetGrip.boundingBox())!;
	const lowerContent = workspace
		.locator('.dv-groupview')
		.filter({
			has: page
				.locator('.workspace-pane-grip')
				.filter({ hasText: statusIsAbove ? 'Quick commands' : 'Server status' }),
		})
		.locator('.dv-content-container');
	const dropBounds = (await lowerContent.boundingBox())!;
	await page.mouse.move(dragStart.x + dragStart.width / 2, dragStart.y + dragStart.height / 2);
	await page.mouse.down();
	try {
		for (const fraction of [0.1, 0.9]) {
			await page.mouse.move(targetGripBounds.x + targetGripBounds.width * fraction, targetGripBounds.y + 12, {
				steps: 15,
			});
			await expect(preview).toHaveCount(0);
		}
		await page.mouse.move(dropBounds.x + dropBounds.width / 2, dropBounds.y + dropBounds.height * 0.72, {
			steps: 15,
		});
		await expect(workspace.locator('.dv-drop-target-selection.dv-drop-target-bottom:visible')).toHaveCount(1);
	} finally {
		await page.mouse.up();
	}
	await expect
		.poll(async () => (await statusGrip.boundingBox())!.y > (await commandsGrip.boundingBox())!.y)
		.toBe(statusIsAbove);
	await layout.click();
	await page.getByRole('menuitem', { name: 'Reset layout', exact: true }).click();
	await expect.poll(geometry).toEqual(original);

	// The terminal itself must move for a valid half-pane preview.
	const profile = await workspace.locator('.workspace-surface').getAttribute('data-profile');
	const layoutPath = base + '/layouts/' + profile;
	const saved = page.waitForResponse(
		(response) => new URL(response.url()).pathname === layoutPath && response.request().method() === 'PUT',
	);
	const sourceTerminal = (await terminalGrip.boundingBox())!;
	const targetFiles = (await workspace.locator('.workspace-dock-anchor[data-pane="files"]').boundingBox())!;
	await page.mouse.move(sourceTerminal.x + sourceTerminal.width / 2, sourceTerminal.y + sourceTerminal.height / 2);
	await page.mouse.down();
	try {
		await page.mouse.move(targetFiles.x + targetFiles.width * 0.1, targetFiles.y + targetFiles.height / 2, {
			steps: 25,
		});
		await expect(workspace.locator('.dv-drop-target-selection.dv-drop-target-left:visible')).toHaveCount(1);
	} finally {
		await page.mouse.up();
	}
	await expect.poll(geometry).not.toEqual(original);
	const savedResponse = await saved;
	expect(savedResponse.status()).toBe(204);
	const written = WorkspaceLayoutResponseSchema.parse({ layout: savedResponse.request().postDataJSON() }).layout!;
	const readBack = WorkspaceLayoutResponseSchema.parse(await host.json(layoutPath)).layout!;
	expect(dockStructure(readBack.dock, readBack.tools)).toBe(dockStructure(written.dock, written.tools));
	await layout.click();
	await page.getByRole('menuitem', { name: 'Reset layout', exact: true }).click();

	// Exercise all four real half-pane targets with the terminal as the source.
	for (const [edge, fx, fy, axis, sign] of [
		['left', 0.15, 0.5, 'x', -1],
		['right', 0.85, 0.5, 'x', 1],
		['top', 0.5, 0.15, 'y', -1],
		['bottom', 0.5, 0.85, 'y', 1],
	] as const) {
		const targetPane = workspace.locator('.workspace-dock-anchor[data-pane="status"]');
		const sourcePane = workspace.locator('.workspace-dock-anchor[data-pane="terminal"]');
		await expect.poll(geometry).toEqual(original);
		// Target Dockview's actual drop surface rather than a teleported pane whose
		// content can be clipped by its group, especially near the bottom edge.
		const targetSurface = workspace
			.locator('.dv-groupview')
			.filter({ has: page.locator('.workspace-pane-grip').filter({ hasText: 'Server status' }) })
			.locator('.dv-content-container');
		await expect(targetSurface).toBeVisible();
		const initial = await geometry();
		const from = (await terminalGrip.boundingBox())!;
		const to = (await targetSurface.boundingBox())!;
		await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
		await page.mouse.down();
		try {
			await page.mouse.move(to.x + to.width * fx, to.y + to.height * fy, { steps: 25 });
			await expect(workspace.locator(`.dv-drop-target-selection.dv-drop-target-${edge}:visible`)).toHaveCount(1);
		} finally {
			await page.mouse.up();
		}
		await expect.poll(geometry).not.toEqual(initial);
		await expect
			.poll(async () => {
				const a = (await sourcePane.boundingBox())!;
				const b = (await targetPane.boundingBox())!;
				return Math.sign(a[axis] - b[axis]);
			})
			.toBe(sign);
		await layout.click();
		await page.getByRole('menuitem', { name: 'Reset layout', exact: true }).click();
	}

	const grip = workspace.locator('.workspace-pane-grip').filter({ hasText: 'Server status' });
	await expect(grip).toBeVisible();
	const terminalPane = workspace.locator('.workspace-dock-anchor[data-pane="terminal"]');

	const relativePosition = () =>
		workspace.locator('.workspace-dock-anchor[data-pane="status"]').evaluate((element) => {
			const terminal = element.closest('.workspace-dock')!.querySelector('[data-pane="terminal"]')!;
			return element.getBoundingClientRect().left - terminal.getBoundingClientRect().left;
		});

	await expect.poll(relativePosition).toBeLessThan(0);
	const source = (await grip.boundingBox())!;
	const target = (await terminalPane.boundingBox())!;
	await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
	await page.mouse.down();
	try {
		await page.mouse.move(target.x + target.width - 20, target.y + target.height / 2, { steps: 25 });
	} finally {
		await page.mouse.up();
	}
	await expect.poll(relativePosition).toBeGreaterThan(0);
	await layout.click();
	await page.getByRole('menuitem', { name: 'Reset layout', exact: true }).click();
	await expect.poll(relativePosition).toBeLessThan(0);
	await workspace.getByRole('button', { name: 'Finish editing', exact: true }).click();
	await expect(workspace.locator('.workspace-pane-grip')).toHaveCount(0);
	await expect(workspace.locator('.workspace-layout-edit-bar')).toHaveCount(0);

	const files = workspace.locator('.workspace-files');
	const entry = files.getByRole('button', { name: 'file.txt', exact: true });
	await expect(entry).toBeVisible();
	const list = files.locator('.workspace-file-list');
	const folder = files.getByRole('button', { name: 'prefetch-fixture', exact: true });
	const prefetchedFile = files.getByRole('button', { name: 'prefetched.txt', exact: true });
	await page.mouse.move(0, 0);
	await files.getByRole('button', { name: 'Refresh directory', exact: true }).click();
	await expect(list).toHaveAttribute('aria-busy', 'false');
	await expect(entry.locator('[data-file-icon="document"] svg')).toBeVisible();
	await expect(folder.locator('[data-file-icon="folder"] svg')).toBeVisible();
	await expect(files.locator('.workspace-file-icon img')).toHaveCount(0);
	const releaseDirectory = Promise.withResolvers<void>();

	const history = async () => WorkspacePathHistorySchema.parse(await host.json(fileBase + '/path-history')).paths;

	await expect.poll(history).toEqual(['/']);
	let reads = 0;
	const directoryRequests = '**/directory?*';
	await page.route(directoryRequests, async (route) => {
		if (new URL(route.request().url()).searchParams.get('path') === '/prefetch-fixture') {
			reads++;
			await releaseDirectory.promise;
		}
		await route.continue();
	});
	try {
		await folder.hover();
		await expect.poll(() => reads).toBe(1);
		await expect(list).toHaveAttribute('aria-busy', 'false');
		expect(await history()).toEqual(['/']);
		await folder.click();
		await expect(list).toHaveAttribute('aria-busy', 'true');
		releaseDirectory.resolve();
		await expect(prefetchedFile).toBeVisible();
		expect(reads).toBe(1);
		await expect.poll(history).toEqual(['/prefetch-fixture', '/']);

		const parent = files.getByRole('button', { name: 'Parent directory', exact: true });
		await parent.click();
		await folder.click();
		await expect(prefetchedFile).toBeVisible();
		expect(reads).toBe(1);
		await files.getByRole('button', { name: 'Refresh directory', exact: true }).click();
		await expect.poll(() => reads).toBe(2);
		await parent.click();
		await expect(entry).toBeVisible();
	} finally {
		releaseDirectory.resolve();
		await page.unroute(directoryRequests);
	}
	const address = files.getByRole('combobox', { name: 'Remote path' });
	const historyButton = files.getByRole('button', { name: 'Path history', exact: true });
	const historyList = page.getByRole('listbox', { name: 'Path history', exact: true });
	const savedFolder = historyList.getByRole('option', { name: '/prefetch-fixture', exact: true });
	await address.click();
	await address.fill('prefetch');
	await expect(savedFolder).toBeVisible();
	const fieldBounds = (await files.locator('.workspace-path-field').boundingBox())!;
	const historyBounds = (await page.locator('.workspace-path-history').boundingBox())!;
	expect(historyBounds.x).toBeCloseTo(fieldBounds.x, 0);
	expect(historyBounds.width).toBeCloseTo(fieldBounds.width, 0);
	await expect(historyList.getByRole('option')).toHaveCount(2);
	const typedPath = historyList.getByRole('option', { name: 'prefetch', exact: true });
	await expect(address).toHaveAttribute('aria-activedescendant', (await typedPath.getAttribute('id'))!);
	await address.press('ArrowDown');
	await expect(address).toHaveAttribute('aria-activedescendant', (await savedFolder.getAttribute('id'))!);
	await address.press('Enter');
	await expect(prefetchedFile).toBeVisible();
	await expect.poll(history).toEqual(['/prefetch-fixture', '/']);
	await files.getByRole('button', { name: 'Parent directory', exact: true }).click();
	await expect(entry).toBeVisible();
	await historyButton.click();
	await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
	await savedFolder.click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Copy path', exact: true }).click();
	await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('/prefetch-fixture');
	await savedFolder.click({ button: 'right' });
	const removal = page.waitForResponse(
		(response) =>
			response.request().method() === 'DELETE' && new URL(response.url()).pathname.endsWith('/path-history'),
	);
	await page.getByRole('menuitem', { name: 'Remove from history', exact: true }).click();
	const removed = await removal;
	expect(removed.status(), await removed.text()).toBe(204);
	await expect(savedFolder).toHaveCount(0);
	await expect.poll(history).toEqual(['/']);
	await historyButton.click();
	await expect(folder).toBeVisible();
	const toolbar = files.locator('.workspace-file-tools');
	await expect(toolbar.getByRole('button', { name: 'Upload folder', exact: true })).toHaveCount(1);
	for (const name of [
		'Upload files',
		'Upload folder',
		'Refresh directory',
		'Search this folder and subfolders',
		'Sort files',
		'Show hidden files',
		'Change terminal to this directory',
		'Follow terminal directory',
		'Favorite paths',
	]) {
		await expect(toolbar.getByRole('button', { name, exact: true })).toBeVisible();
	}
	const follow = toolbar.getByRole('button', { name: 'Follow terminal directory', exact: true });
	const refresh = toolbar.getByRole('button', { name: 'Refresh directory', exact: true });
	const releaseFollow = Promise.withResolvers<void>();
	const directorySync = '**/terminal-directory';
	await page.route(directorySync, async (route) => {
		await releaseFollow.promise;
		await route.fulfill({ json: { path: '/' } });
	});
	try {
		await follow.click();
		await expect(follow).toHaveAttribute('data-loading-animation', 'spinner');
		await expect(follow).toBeDisabled();
		await expect(refresh).not.toHaveAttribute('aria-busy', 'true');
		await expect(entry).toBeVisible();
		releaseFollow.resolve();
		await expect(follow).toBeEnabled();
		await expect(follow).not.toHaveAttribute('data-loading-animation', 'spinner');
		await expect(entry).toBeVisible();
	} finally {
		releaseFollow.resolve();
		await page.unroute(directorySync);
	}
	const favorites = toolbar.getByRole('button', { name: 'Favorite paths' });
	const manageFavorites = page.getByRole('dialog', { name: 'Favorite paths' });
	await favorites.click();
	await page.getByRole('menuitem', { name: 'Fixture path', exact: true }).click();
	await expect(prefetchedFile).toBeVisible();
	await expect(manageFavorites).toHaveCount(0);
	await favorites.click();
	await page.getByRole('menuitem', { name: 'Manage favorite paths', exact: true }).click();
	await expect(manageFavorites).toBeVisible();
	await manageFavorites.getByRole('button', { name: 'Close', exact: true }).click();
	await files.getByRole('button', { name: 'Parent directory', exact: true }).click();
	await expect(entry).toBeVisible();
	const modified = entry.locator('.workspace-file-modified');
	await expect(modified).toBeVisible();
	await files.evaluate((element) => {
		element.style.maxWidth = '250px';
	});
	await expect(modified).toBeHidden();
	await expect(entry.locator('.workspace-file-size')).toBeVisible();
	await expect(entry).toBeVisible();
	await files.evaluate((element) => element.style.removeProperty('max-width'));
	await entry.click();
	const listBounds = (await list.boundingBox())!;
	await list.dispatchEvent('contextmenu', {
		button: 2,
		clientX: listBounds.x + 16,
		clientY: listBounds.y + listBounds.height - 8,
	});
	await expect(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeDisabled();
	await expect(page.getByRole('menuitem', { name: 'Delete', exact: true })).toBeDisabled();
	await expect(page.getByRole('menuitem', { name: 'New file', exact: true })).toBeEnabled();
	await page.keyboard.press('Escape');
	const fileRow = (await entry.boundingBox())!;
	await entry.dispatchEvent('pointerdown', {
		pointerType: 'touch',
		pointerId: 9,
		button: 0,
		buttons: 1,
		clientX: fileRow.x + 12,
		clientY: fileRow.y + 8,
	});
	await expect(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeVisible();
	await entry.dispatchEvent('pointerup', { pointerType: 'touch', pointerId: 9, button: 0 });
	await page.keyboard.press('Escape');

	await entry.hover();
	await page.mouse.wheel(0, -90);
	await expect(list).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
	await page.keyboard.down('Control');
	try {
		await page.mouse.wheel(0, -90);
	} finally {
		await page.keyboard.up('Control');
	}
	await expect(list).toHaveCSS('transform', 'matrix(1.1, 0, 0, 1.1, 0, 0)');
	await expect.poll(async () => (await entry.boundingBox())!.height).toBeGreaterThan(fileRow.height);
	await files.evaluate((element) => (element.style.maxWidth = '240px'));
	try {
		await expect(files.locator('.workspace-file-viewport')).toHaveAttribute('data-file-layout', 'compact');
		await expect(entry).toHaveCSS('border-bottom-width', '1px');
		await expect(refresh).not.toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
	} finally {
		await files.evaluate((element) => element.style.removeProperty('max-width'));
	}
	const ids = SessionListResponseSchema.parse(await host.json(base + '/sessions')).items.map((session) => session.id);
	const divider = workspace
		.locator('.dv-split-view-container.dv-horizontal > .dv-sash-container > .dv-sash:visible')
		.first();
	const pane = workspace.locator('.workspace-terminal-slot');

	const width = async () => (await pane.boundingBox())!.width;

	const alignedPanes = () =>
		workspace.evaluate((element) => {
			if (element.getAnimations().length) return 0;
			const dock = element.querySelector('.workspace-dock')!;
			const groups = [...dock.querySelectorAll('.dv-groupview > .dv-content-container')].map((group) =>
				group.getBoundingClientRect(),
			);
			return [...dock.querySelectorAll('.workspace-dock-anchor')].filter((anchor) => {
				const pane = anchor.getBoundingClientRect();
				return groups.some((group) =>
					(['left', 'top', 'right', 'bottom'] as const).every(
						(edge) => Math.abs(pane[edge] - group[edge]) < 1,
					),
				);
			}).length;
		});

	const normalWidth = await width();
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await expect(page.locator('html')).toHaveAttribute('data-ui-motion', 'full');
	await workspace.getByRole('button', { name: 'Maximize', exact: true }).click();
	await expect.poll(alignedPanes).toBe(4);
	await expect.poll(width).toBeGreaterThan(normalWidth);
	const before = await width();
	const bounds = (await divider.boundingBox())!;
	await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
	await page.mouse.down();
	await page.mouse.move(bounds.x + bounds.width / 2 + 38, bounds.y + bounds.height / 2, { steps: 8 });
	await page.mouse.up();
	await expect.poll(async () => Math.abs((await width()) - before)).toBeGreaterThan(5);
	const splitRatio = await pane.evaluate(
		(element) =>
			element.getBoundingClientRect().width / element.closest('.workspace-dock')!.getBoundingClientRect().width,
	);
	await expect
		.poll(async () => {
			const { layout } = WorkspaceLayoutResponseSchema.parse(await host.json(base + '/layouts/wide'));
			return layout && dockSizes(layout.dock)['HORIZONTAL:files,terminal'];
		})
		.toBeCloseTo(splitRatio, 2);
	await workspace.getByRole('button', { name: 'Restore window', exact: true }).click();
	await expect.poll(alignedPanes).toBe(4);
	await expect.poll(width).toBeLessThan(before);
	await page.emulateMedia({ reducedMotion: 'reduce' });
	for (const width of [470, 1600]) {
		await page.setViewportSize({ width, height: 1000 });
		await expect(workspace.locator('.xterm')).toBeVisible();
		if (width === 470) {
			await workspace.getByRole('button', { name: 'Files', exact: true }).click();
			const sheet = page.getByRole('dialog', { name: 'Files', exact: true });
			await sheet.getByRole('button', { name: 'Path history', exact: true }).click();
			await sheet.getByRole('option', { name: '/', exact: true }).click();
			await expect(sheet.getByRole('combobox', { name: 'Remote path' })).toHaveValue('/');
			await verifyFolderPicker(page, sheet);
			await sheet.getByRole('button', { name: 'Close', exact: true }).click();
			await workspace.getByRole('button', { name: 'Server status', exact: true }).click();
			const status = page.getByRole('dialog', { name: /^Server status\b/u });
			await expect(status.locator('.workspace-status-panel')).toHaveAttribute('data-status-scale', '1.20');
			await expect(status.locator('.metric-row')).toHaveCount(5);
			await expect(status.locator('.metric-track:visible')).toHaveCount(4);
			await expect(status.locator('.monitor-header > strong')).toBeHidden();
			const address = status
				.locator('.workspace-status-title')
				.getByRole('button', { name: 'Copy server address: sdk-repository.test' });
			await expect(address).toBeVisible();
			await expect
				.poll(() =>
					address.locator('.host-name').evaluate((element) => element.scrollWidth - element.clientWidth),
				)
				.toBeLessThanOrEqual(1);
			await status.getByRole('button', { name: 'Close', exact: true }).click();
		}
		expect(
			SessionListResponseSchema.parse(await host.json(base + '/sessions')).items.map((session) => session.id),
		).toEqual(ids);
	}
	await expect(list).toHaveCSS('transform', 'matrix(1.1, 0, 0, 1.1, 0, 0)');
}

export async function verifyWorkspaceSessionPresentation(
	page: Page,
	workspace: Locator,
	host: Host,
	pauseStatus: () => () => void,
): Promise<string> {
	const active = workspace.locator('.workspace-tab-panel[data-state="active"]');
	const files = active.locator('.workspace-file-list');
	const terminal = active.locator('.workspace-terminal-slot');
	const terminalRows = terminal.locator('.xterm-rows');
	const commands = active.locator('[data-pane="commands"]');
	const address = active.getByRole('button', { name: 'Copy server address: sdk-repository.test' });

	const width = async () => (await terminal.boundingBox())!.width;

	const session = SessionListResponseSchema.parse(await host.json(base + '/sessions')).items[0];
	const profile = await active.locator('.workspace-surface').getAttribute('data-profile');

	await workspace.getByRole('button', { name: 'New session', exact: true }).click();
	await workspace.getByRole('button', { name: 'Workspace test SSH', exact: true }).click();
	const first = workspace.getByRole('tab', { name: 'Workspace test SSH · 1', exact: true });
	const second = workspace.getByRole('tab', { name: 'Workspace test SSH · 2', exact: true });
	await expect(second).toHaveAttribute('aria-selected', 'true');
	await expect(address).toBeVisible();
	await expect(files).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
	const secondWidth = await width();

	const releaseStatus = pauseStatus();
	try {
		await first.click();
		await expect(address).toBeVisible();
		await expect(active.locator('.metric-row')).toHaveCount(5);
	} finally {
		releaseStatus();
	}
	await expect(files).toHaveCSS('transform', 'matrix(1.1, 0, 0, 1.1, 0, 0)');
	const before = await width();
	const divider = active
		.locator('.dv-split-view-container.dv-horizontal > .dv-sash-container > .dv-sash:visible')
		.first();
	const bounds = (await divider.boundingBox())!;
	await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
	await page.mouse.down();
	await page.mouse.move(bounds.x + bounds.width / 2 - 30, bounds.y + bounds.height / 2, { steps: 6 });
	await page.mouse.up();
	await expect.poll(async () => Math.abs((await width()) - before)).toBeGreaterThan(5);
	const firstWidth = await width();

	await second.click();
	await expect.poll(width).toBeCloseTo(secondWidth, 0);
	await first.click();
	await expect.poll(width).toBeCloseTo(firstWidth, 0);
	await expect(commands).toBeVisible();
	await workspace.getByRole('button', { name: 'Session options', exact: true }).click();
	await page.getByRole('menuitem', { name: 'Quick commands', exact: true }).click();
	await expect(commands).toHaveCount(0);
	await second.click();
	await expect(commands).toHaveCount(0);
	await expect.poll(width).toBeCloseTo(secondWidth, 0);
	await expect(files).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');

	await first.click();
	await expect(commands).toHaveCount(0);
	await expect(files).toHaveCSS('transform', 'matrix(1.1, 0, 0, 1.1, 0, 0)');
	const suspendedWidth = await width();
	const fontSize = await terminalRows.evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
	await active.locator('.workspace-terminal').dispatchEvent('wheel', { ctrlKey: true, deltaY: -90 });
	await expect(terminalRows).toHaveCSS('font-size', `${fontSize + 1}px`);
	const surface = active.locator('.workspace-surface');
	const viewport = page.viewportSize()!;

	const savedFont = async (profile: 'compact' | 'wide') =>
		WorkspaceLayoutResponseSchema.parse(await host.json(base + '/layouts/' + profile)).layout?.scales?.terminal;

	await expect.poll(() => savedFont('wide')).toBe(fontSize + 1);
	await page.setViewportSize({ width: 390, height: viewport.height });
	await expect(surface).toHaveAttribute('data-profile', 'compact');
	await expect(terminalRows).toHaveCSS('font-size', `${fontSize}px`);
	await active.locator('.workspace-terminal').dispatchEvent('wheel', { ctrlKey: true, deltaY: 90 });
	await expect(terminalRows).toHaveCSS('font-size', `${fontSize - 1}px`);
	await expect.poll(() => savedFont('compact')).toBe(fontSize - 1);
	await page.setViewportSize(viewport);
	await expect(surface).toHaveAttribute('data-profile', 'wide');
	await expect(terminalRows).toHaveCSS('font-size', `${fontSize + 1}px`);
	const markPath = base + '/sessions/' + session.id + '/mark';

	// Mutations made outside the window must still arrive via the shared topic
	// after the desktop tile has been remounted by the viewport changes above.
	const attachmentId = SessionListResponseSchema.parse(await host.json(base + '/sessions')).items.find(
		(item) => item.id === session.id,
	)?.attachmentId;
	await host.json(markPath, { marked: true, attachmentId }, 'PATCH');
	await expect(first).toHaveAttribute('aria-description', 'Marked for suspend');
	await host.json(markPath, { marked: false, attachmentId }, 'PATCH');
	await expect(first).toHaveAttribute('aria-description', 'Connected');

	async function setMark(marked: boolean, tab: Locator) {
		await tab.click({ button: 'right' });
		const response = page.waitForResponse(
			(value) => new URL(value.url()).pathname === markPath && value.request().method() === 'PATCH',
		);
		await page.getByRole('menuitem', { name: marked ? 'Mark for suspend' : 'Unmark suspend', exact: true }).click();
		const result = await response;
		expect(result.status(), await result.text()).toBe(200);
		expect(await result.json()).toMatchObject({ id: session.id, state: 'attached', markedForSuspend: marked });
		expect(
			SessionListResponseSchema.parse(await host.json(base + '/sessions')).items.find(
				(item) => item.id === session.id,
			),
		).toMatchObject({ state: 'attached', markedForSuspend: marked });
		await expect(tab).toHaveAttribute('aria-description', marked ? 'Marked for suspend' : 'Connected');
	}

	await setMark(true, first);
	await expect(active.locator('.xterm')).toBeVisible();
	const release = page.waitForResponse(
		(value) =>
			new URL(value.url()).pathname === base + '/sessions/' + session.id + '/release' &&
			value.request().method() === 'POST',
	);
	await workspace.getByRole('button', { name: 'Close tab Workspace test SSH · 1', exact: true }).click();
	const released = await release;
	expect(released.status(), await released.text()).toBe(204);
	await expect(first).toHaveCount(0);
	await workspace.getByRole('button', { name: 'New session', exact: true }).click();
	const suspendedSessions = workspace.getByRole('region', { name: 'Suspended sessions', exact: true });
	const resume = suspendedSessions.getByRole('button', { name: 'Resume · Workspace test SSH', exact: true });
	const suspended = SessionListResponseSchema.parse(await host.json(base + '/sessions')).items.find(
		(item) => item.id === session.id,
	);
	expect(suspended).toMatchObject({
		state: 'suspended',
		presentation: { [profile!]: { scales: { files: 1.1, terminal: fontSize + 1 } } },
	});
	await expect(resume).toBeVisible();
	await expect(resume).toContainText('Suspended SSH session');
	await expect(resume).toContainText('sdk-repository.test:');
	await resume.click();
	await expect.poll(width, { message: JSON.stringify(suspended?.presentation) }).toBeCloseTo(suspendedWidth, 0);
	await expect(files).toHaveCSS('transform', 'matrix(1.1, 0, 0, 1.1, 0, 0)');
	await expect(terminalRows).toHaveCSS('font-size', `${fontSize + 1}px`);
	await expect(commands).toHaveCount(0);
	const resumedTab = workspace.getByRole('tab', { selected: true });
	await expect(resumedTab).toHaveAttribute('aria-description', 'Marked for suspend');
	await setMark(false, resumedTab);
	const resumedLabel = await resumedTab.innerText();
	const closed = page.waitForResponse(
		(value) =>
			new URL(value.url()).pathname === base + '/sessions/' + session.id + '/release' &&
			value.request().method() === 'POST',
	);
	await workspace.getByRole('button', { name: 'Close tab ' + resumedLabel.trim(), exact: true }).click();
	const closeResponse = await closed;
	expect(closeResponse.status(), await closeResponse.text()).toBe(204);
	await expect(workspace.getByRole('tab', { name: 'Workspace test SSH', exact: true })).toHaveAttribute(
		'aria-selected',
		'true',
	);
	await expect(workspace.getByRole('button', { name: 'Close tab Workspace test SSH', exact: true })).toBeVisible();
	const remaining = SessionListResponseSchema.parse(await host.json(base + '/sessions')).items;
	expect(remaining.some((item) => item.id === session.id)).toBe(false);
	expect(remaining).toEqual([
		expect.objectContaining({ connectionId: session.connectionId, state: 'attached', terminal: 'running' }),
	]);
	return remaining[0].id;
}

export async function verifyTerminalSelection(workspace: Locator): Promise<void> {
	const terminal = workspace.locator('.workspace-terminal');
	const row = terminal.locator('.xterm-rows > div').filter({ hasText: 'audit selectable' }).first();
	await expect(row).toBeVisible();
	const { x, y, height } = (await row.boundingBox())!;
	await terminal.evaluate(
		(element, point) => {
			const touch = { identifier: 1, target: element, clientX: point.x, clientY: point.y };
			const event = new Event('touchstart', { bubbles: true, cancelable: true });
			Object.defineProperties(event, {
				touches: { value: [touch] },
				targetTouches: { value: [touch] },
				changedTouches: { value: [touch] },
			});
			element.dispatchEvent(event);
		},
		{ x: x + 10, y: y + height / 2 },
	);
	await expect(workspace.getByRole('button', { name: 'Adjust selection start', exact: true })).toBeVisible();
	await terminal.evaluate((element) => {
		const event = new Event('touchend', { bubbles: true, cancelable: true });
		Object.defineProperty(event, 'touches', { value: [] });
		element.dispatchEvent(event);
	});
	await expect(workspace.getByRole('button', { name: 'Copy selection', exact: true })).toBeEnabled();
	await workspace.getByRole('button', { name: 'Clear selection', exact: true }).click();
}

export async function verifyTerminalMouseCoordinates(
	workspace: Locator,
	write: (data: string) => void,
	read: () => string,
): Promise<void> {
	const terminal = workspace.locator('.xterm');
	const screen = terminal.locator('.xterm-screen');

	async function clickCell() {
		const start = read().length;
		await screen.evaluate((element) => {
			const rect = element.getBoundingClientRect();
			const point = { clientX: rect.left + rect.width * 0.68, clientY: rect.top + rect.height * 0.42 };
			element.dispatchEvent(new MouseEvent('mousedown', { ...point, bubbles: true, buttons: 1 }));
			element.dispatchEvent(new MouseEvent('mouseup', { ...point, bubbles: true }));
		});

		const cell = () => read().slice(start).split('\x1b[<0;')[1]?.split('M')[0];

		await expect.poll(cell).toMatch(/^\d+;\d+$/u);
		return cell();
	}

	write('\x1b[?1006h\x1b[?1000h');
	await expect(terminal).toHaveClass(/\benable-mouse-events\b/u);
	try {
		const cell = await clickCell();
		await workspace.evaluate((element: HTMLElement) => (element.style.transform = 'scale(.62, .8)'));
		expect(await clickCell()).toBe(cell);
	} finally {
		await workspace.evaluate((element: HTMLElement) => element.style.removeProperty('transform'));
		write('\x1b[?1000l\x1b[?1006l');
	}
}

/** Operate on disposable remote files through the same controls a user sees. */
export async function verifyFileMutations(page: Page, workspace: Locator, directory: string) {
	const files = workspace.locator('.workspace-files');

	const entry = (name: string) => files.getByRole('button', { name, exact: true });

	const list = files.locator('.workspace-file-list');
	await expect(entry('file.txt')).toBeVisible();
	await files.getByRole('button', { name: 'Search this folder and subfolders', exact: true }).click();
	const query = files.getByRole('searchbox', { name: 'Search this folder and subfolders', exact: true });
	await expect(query).toBeFocused();
	await query.fill('file.txt');
	await expect(entry('file.txt')).toBeVisible();
	await expect(list).toHaveAttribute('aria-busy', 'false');
	const searchRequests = '**/files/search?*';
	const refreshSearchStarted = Promise.withResolvers<void>();
	const releaseSearchRefresh = Promise.withResolvers<void>();
	await page.route(searchRequests, async (route) => {
		if (new URL(route.request().url()).searchParams.get('query') === 'file.txt') {
			refreshSearchStarted.resolve();
			await releaseSearchRefresh.promise;
		}
		await route.continue();
	});
	try {
		await query.press('Enter');
		await refreshSearchStarted.promise;
		await expect(list).toHaveAttribute('aria-busy', 'true');
		await expect(list.locator('.workspace-file-row')).toHaveCount(0);
	} finally {
		releaseSearchRefresh.resolve();
		await page.unroute(searchRequests);
	}
	await expect(entry('file.txt')).toBeVisible();
	await expect(list).toHaveAttribute('aria-busy', 'false');
	const searchStarted = Promise.withResolvers<void>();
	const releaseSearch = Promise.withResolvers<void>();
	await page.route(searchRequests, async (route) => {
		if (new URL(route.request().url()).searchParams.get('query') === 'qa-no-matching-file') {
			searchStarted.resolve();
			await releaseSearch.promise;
		}
		await route.continue();
	});
	try {
		await query.fill('qa-no-matching-file');
		await searchStarted.promise;
		await expect(list).toHaveAttribute('aria-busy', 'true');
		await expect(list.locator('.workspace-file-row')).toHaveCount(0);
		await expect(list.getByText('No matching files', { exact: true })).toHaveCount(0);
	} finally {
		releaseSearch.resolve();
		await page.unroute(searchRequests);
	}
	await expect(list.getByText('No matching files', { exact: true })).toBeVisible();
	await files.getByRole('button', { name: 'Clear search', exact: true }).click();
	await expect(query).toHaveValue('');
	await expect(query).toBeFocused();
	await files.getByRole('button', { name: 'Close search', exact: true }).click();
	await expect(entry('file.txt')).toBeVisible();
	await list.focus();
	await list.press('Control+Shift+n');
	const folder = page.getByRole('dialog', { name: 'New directory', exact: true });
	await folder.getByRole('textbox', { name: 'Name', exact: true }).fill('qa-folder');
	await folder.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(entry('qa-folder')).toBeVisible();
	expect((await stat(join(directory, 'qa-folder'))).isDirectory()).toBe(true);
	await entry('qa-folder').click();
	await expect(entry('Parent directory')).toBeVisible();

	await list.click({ button: 'right', position: { x: 20, y: 60 } });
	await page.getByRole('menuitem', { name: 'New file', exact: true }).click();
	const create = page.getByRole('dialog', { name: 'New file', exact: true });
	await create.getByRole('textbox', { name: 'Name', exact: true }).fill('qa-file.txt');
	await create.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(entry('qa-file.txt')).toBeVisible();
	await entry('qa-file.txt').click();
	await entry('qa-file.txt').press('F2');
	const rename = page.getByRole('dialog', { name: 'Rename', exact: true });
	await rename.getByRole('textbox', { name: 'Name', exact: true }).fill('renamed.txt');
	await rename.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(entry('renamed.txt')).toBeVisible();
	await entry('renamed.txt').click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Permissions', exact: true }).click();
	const permissions = page.getByRole('dialog', { name: 'Permissions', exact: true });
	await permissions.getByRole('textbox', { name: 'Permissions (octal)', exact: true }).fill('600');
	const refreshStarted = Promise.withResolvers<void>();
	const releaseRefresh = Promise.withResolvers<void>();
	const directoryRequests = '**/directory?*';
	await page.route(directoryRequests, async (route) => {
		if (new URL(route.request().url()).searchParams.get('path') === '/qa-folder') {
			refreshStarted.resolve();
			await releaseRefresh.promise;
		}
		await route.continue();
	});
	const deletion = page.getByRole('dialog', { name: 'Delete', exact: true });
	try {
		await permissions.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(permissions).toHaveCount(0);
		expect((await stat(join(directory, 'qa-folder', 'renamed.txt'))).mode & 0o777).toBe(0o600);
		await refreshStarted.promise;
		await expect(list).toHaveAttribute('aria-busy', 'false');
		await entry('renamed.txt').click();
		await entry('renamed.txt').press('Delete');
		await expect(deletion).toBeVisible();
		await deletion.getByRole('button', { name: 'Cancel', exact: true }).click();
		await expect(entry('renamed.txt')).toBeVisible();
	} finally {
		releaseRefresh.resolve();
		await page.unroute(directoryRequests);
	}
	await expect(list).toHaveAttribute('aria-busy', 'false');
	await entry('renamed.txt').press('Delete');
	await expect(deletion).toBeVisible();
	// A modal temporarily hides the background from accessibility queries. Wait
	// for the actual removal response before interpreting a missing row as success.
	const fileRemoved = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname.endsWith('/files/remove') && response.request().method() === 'POST',
	);
	await deletion.getByRole('contentinfo').getByRole('button', { name: 'Delete', exact: true }).click();
	const fileResult = await fileRemoved;
	expect(fileResult.request().postDataJSON()).toEqual({ paths: ['/qa-folder/renamed.txt'] });
	expect(fileResult.status(), await fileResult.text()).toBe(204);
	await expect(deletion).toHaveCount(0);
	await expect(entry('Parent directory')).toBeVisible();
	await expect(entry('renamed.txt')).toHaveCount(0);
	await expect(stat(join(directory, 'qa-folder', 'renamed.txt'))).rejects.toMatchObject({ code: 'ENOENT' });

	// A same-name file must not be replaced before explicit confirmation.
	const existing = join(directory, 'qa-folder', 'file.txt');
	await writeFile(existing, 'existing bytes');
	await entry('Parent directory').click();
	await entry('file.txt').click();
	await entry('file.txt').press('Control+c');
	await entry('qa-folder').click();
	await files.getByRole('button', { name: 'Refresh directory', exact: true }).click();
	await expect(entry('file.txt')).toBeVisible();
	await list.focus();
	await list.press('Control+v');
	const overwrite = page.getByRole('dialog', { name: 'Replace existing files?', exact: true });
	await expect(overwrite).toBeVisible();
	expect(await readFile(existing, 'utf8')).toBe('existing bytes');
	await overwrite.getByRole('contentinfo').getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(overwrite).toHaveCount(0);
	expect(await readFile(existing, 'utf8')).toBe('existing bytes');
	await list.focus();
	await list.press('Control+v');
	await expect(overwrite).toBeVisible();
	await overwrite.getByRole('button', { name: 'Continue', exact: true }).click();
	await expect(overwrite).toHaveCount(0);
	// The dialog closes when the transfer is accepted. The SFTP commit then renames the staged file into place.
	await expect(async () => {
		expect(await readFile(existing, 'utf8')).toBe('example file');
	}).toPass({ timeout: 5000 });

	await entry('Parent directory').click();
	await expect(entry('qa-folder')).toBeVisible();
	await expect(entry('file.txt')).toBeVisible();
	await entry('qa-folder').click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
	await expect(deletion).toBeVisible();
	const removed = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname.endsWith('/files/remove') && response.request().method() === 'POST',
	);
	await deletion.getByRole('contentinfo').getByRole('button', { name: 'Delete', exact: true }).click();
	const result = await removed;
	expect(result.request().postDataJSON()).toEqual({ paths: ['/qa-folder'] });
	expect(result.status(), await result.text()).toBe(204);
	await expect(deletion).toHaveCount(0);
	await expect(entry('qa-folder')).toHaveCount(0);
	await expect(stat(join(directory, 'qa-folder'))).rejects.toMatchObject({ code: 'ENOENT' });
	await expect(entry('file.txt')).toBeVisible();
	expect(await readFile(join(directory, 'file.txt'), 'utf8')).toBe('example file');

	// An explicit file picker is usable without drag and drop, including by keyboard.
	const upload = files.getByRole('button', { name: 'Upload files', exact: true });
	const chooser = page.waitForEvent('filechooser');
	await upload.press('Enter');
	await (
		await chooser
	).setFiles([
		{ name: 'qa-upload.txt', mimeType: 'text/plain', buffer: Buffer.from('picker upload') },
		{ name: 'qa-second.txt', mimeType: 'text/plain', buffer: Buffer.from('second upload') },
	]);
	await expect(entry('qa-upload.txt')).toBeVisible();
	await expect(entry('qa-second.txt')).toBeVisible();
	expect(await readFile(join(directory, 'qa-upload.txt'), 'utf8')).toBe('picker upload');
	expect(await readFile(join(directory, 'qa-second.txt'), 'utf8')).toBe('second upload');

	const dropTree = (replacement: string) =>
		files.evaluate((element, replacement) => {
			const ordinary = new File([replacement || 'plain drop'], 'qa-dropped-file.txt');
			const inside = new File([replacement || 'nested drop'], '内文.txt');

			const tree = (name: string, children: object[]) => ({
				name,
				isDirectory: true,

				createReader() {
					let unread = true;
					return {
						readEntries(accept: (entries: object[]) => void) {
							accept(unread ? children : []);
							unread = false;
						},
					};
				},
			});

			const transfer = new DataTransfer();
			transfer.items.add(new File([], 'qa-dropped-tree'));
			transfer.items.add(ordinary);
			const prototype = DataTransferItem.prototype;
			const original = Object.getOwnPropertyDescriptor(prototype, 'webkitGetAsEntry')!;
			Object.defineProperty(prototype, 'webkitGetAsEntry', {
				...original,

				value(this: DataTransferItem) {
					const local = this.getAsFile();
					if (!local) return null;
					if (local.name === ordinary.name)
						return {
							name: ordinary.name,
							isFile: true,

							file: (accept: (file: File) => void) => accept(ordinary),
						};
					return tree('qa-dropped-tree', [
						tree('empty', []),
						tree('nested', [
							{
								name: inside.name,
								isFile: true,

								file: (accept: (file: File) => void) => accept(inside),
							},
						]),
					]);
				},
			});
			try {
				element.dispatchEvent(
					new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }),
				);
			} finally {
				Object.defineProperty(prototype, 'webkitGetAsEntry', original);
			}
		}, replacement);

	await dropTree('');
	await expect(entry('qa-dropped-tree')).toBeVisible();
	await expect(entry('qa-dropped-file.txt')).toBeVisible();
	expect((await stat(join(directory, 'qa-dropped-tree/empty'))).isDirectory()).toBe(true);
	expect(await readFile(join(directory, 'qa-dropped-tree/nested/内文.txt'), 'utf8')).toBe('nested drop');
	expect(await readFile(join(directory, 'qa-dropped-file.txt'), 'utf8')).toBe('plain drop');
	await entry('qa-dropped-file.txt').click();
	await entry('qa-dropped-tree').click({ modifiers: ['Control'] });
	await entry('qa-dropped-tree').click({ button: 'right' });
	const archive = page.waitForEvent('download');
	await page.getByRole('menuitem', { name: 'Download ZIP', exact: true }).click();
	const download = await archive;
	expect(download.suggestedFilename()).toBe('files.zip');
	expect(await download.failure()).toBeNull();

	await writeFile(join(directory, 'qa-dropped-tree/only-remote.txt'), 'untouched');
	await dropTree('replacement');
	const transferPanel = page.getByRole('dialog', { name: /^Transfers(?:\s*\d+)?$/u });
	await transferPanel.getByRole('button', { name: 'View issue', exact: true }).click();
	const conflict = page.getByRole('dialog', { name: 'File already exists', exact: true });
	await expect(conflict.getByText('/qa-dropped-tree/nested/内文.txt')).toBeVisible();
	await conflict.getByRole('button', { name: 'Skip', exact: true }).click();
	await expect(conflict.getByText('/qa-dropped-file.txt')).toBeVisible();
	const merge = page.waitForResponse(
		(response) =>
			response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/files/upload-tree'),
	);
	await conflict.getByRole('button', { name: 'Overwrite', exact: true }).click();
	const merged = await merge;
	expect(merged.status(), await merged.text()).toBe(204);
	expect(await readFile(join(directory, 'qa-dropped-tree/nested/内文.txt'), 'utf8')).toBe('nested drop');
	expect(await readFile(join(directory, 'qa-dropped-tree/only-remote.txt'), 'utf8')).toBe('untouched');
	expect(await readFile(join(directory, 'qa-dropped-file.txt'), 'utf8')).toBe('replacement');

	// Search, hidden-file toggle and return to the normal listing.
	await writeFile(join(directory, '.qa-hidden'), 'hidden');
	await files.getByRole('button', { name: 'Refresh directory', exact: true }).click();
	const showHidden = files.getByRole('button', { name: 'Show hidden files', exact: true });
	await expect(showHidden).toHaveAttribute('aria-pressed', 'true');
	await expect(entry('.qa-hidden')).toBeVisible();
	await entry('.qa-hidden').click();
	await showHidden.click();
	await expect(entry('.qa-hidden')).toHaveCount(0);
	await expect
		.poll(() => page.evaluate(() => localStorage.getItem('nexus-terminal:file-manager:show-hidden')))
		.toBe('false');
	// A range selection must not reuse an anchor that is no longer visible.
	await entry('qa-upload.txt').click({ modifiers: ['Shift'] });
	await expect(entry('qa-upload.txt')).toHaveAttribute('aria-pressed', 'true');
	await expect(files.locator('.workspace-file-row[aria-pressed="true"]')).toHaveCount(1);
	await entry('qa-second.txt').click({ modifiers: ['Shift'] });
	await expect(files.locator('.workspace-file-row[aria-pressed="true"]')).toHaveCount(2);
	await files.getByRole('button', { name: 'Search this folder and subfolders', exact: true }).click();
	const search = files.getByRole('searchbox', { name: 'Search this folder and subfolders', exact: true });
	await search.fill('qa-upload');
	await search.press('Enter');
	await expect(entry('qa-upload.txt')).toBeVisible();
	await expect(entry('qa-second.txt')).toHaveCount(0);
	await search.press('Escape');
	await expect(files.getByRole('button', { name: 'Search this folder and subfolders', exact: true })).toBeFocused();
	await expect(entry('qa-second.txt')).toBeVisible();
}

async function verifyFolderPicker(page: Page, files: Locator) {
	await page.evaluate(() => {
		const key = 'showDirectoryPicker';
		const original = Object.getOwnPropertyDescriptor(window, key);
		Object.defineProperty(window, key, {
			configurable: true,

			async value() {
				if (original) Object.defineProperty(window, key, original);
				else Reflect.deleteProperty(window, key);
				return {
					kind: 'directory',
					name: 'qa-picked-folder',

					async *values() {
						yield {
							kind: 'directory',
							name: 'empty',

							async *values() {},
						};
						yield {
							kind: 'file',
							name: 'picked.txt',

							getFile: async () => new File(['picked directory'], 'picked.txt'),
						};
					},
				};
			},
		});
	});
	await files.getByRole('button', { name: 'Upload folder', exact: true }).press('Enter');
	await expect(files.getByRole('button', { name: 'qa-picked-folder', exact: true })).toBeVisible();
	await files.getByRole('button', { name: 'qa-picked-folder', exact: true }).click();
	await expect(files.getByRole('button', { name: 'empty', exact: true })).toBeVisible();
	await expect(files.getByRole('button', { name: 'picked.txt', exact: true })).toBeVisible();
	await files.getByRole('button', { name: 'Parent directory', exact: true }).click();
}

export async function verifyWorkspaceTransfers(
	page: Page,
	workspace: Locator,
	fixture: {
		sourceId: string;
		destinationId: string;
		directory: string;
		readStarted: Promise<void>;
		releaseRead: () => void;
	},
): Promise<void> {
	const start = async (name: string) => {
		const response = await page.request.post(
			new URL(fileBase + '/sessions/' + fixture.destinationId + '/files/transfer', page.url()).href,
			{
				data: {
					sourceSessionId: fixture.sourceId,
					paths: ['/' + name],
					destination: '/',
					move: false,
					overwrite: false,
				},
			},
		);
		expect(response.status()).toBe(202);
		return TransferTaskSchema.parse(await response.json());
	};

	const center = page.getByRole('dialog', { name: /^Transfers(?:\s*\d+)?$/u });
	const cards = center.getByRole('article');
	const clearHistory = center.getByRole('button', { name: 'Clear all transfer history', exact: true });
	if (!(await center.isVisible())) await workspace.getByRole('button', { name: 'Transfers', exact: true }).click();
	await expect(center).toBeVisible();
	await start('file.txt');
	await center.getByRole('tab', { name: 'History', exact: true }).click();
	const completed = cards
		.filter({ has: page.getByRole('img', { name: 'Completed', exact: true }) })
		.filter({ hasText: 'file.txt' })
		.filter({ hasText: 'Workspace transfer destination' });
	await expect(completed).toBeVisible();
	await expect(center.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
	await expect(completed.locator('time[datetime]')).toBeVisible();
	await expect(completed.getByRole('progressbar')).toHaveCount(0);
	await completed.getByRole('button', { name: 'file.txt', exact: true }).press('Enter');
	const details = page.getByRole('dialog', { name: 'Transfer details', exact: true });
	const route = details.getByRole('list', { name: 'Transfer route', exact: true });
	const sender = route.getByRole('listitem', { name: 'Sender', exact: true });
	const receiver = route.getByRole('listitem', { name: 'Receiver', exact: true });
	await expect(sender.locator('.workspace-transfer-route-value')).toHaveText('/file.txt');
	await expect(receiver).toContainText('Workspace transfer destination');
	await expect(receiver.locator('.workspace-transfer-route-value')).toHaveText('/file.txt');
	expect(await readFile(join(fixture.directory, 'file.txt'), 'utf8')).toBe('example file');
	await details.getByRole('button', { name: 'Back to History', exact: true }).click();

	await center.getByRole('tab', { name: 'Active', exact: true }).click();
	await expect(clearHistory).toHaveCount(0);
	try {
		const task = await start('blocked.txt');
		const pending = cards.filter({ hasText: 'blocked.txt' });
		let reading = false;
		void fixture.readStarted.then(() => {
			reading = true;
		});
		await expect.poll(() => reading).toBe(true);
		await expect(pending.getByRole('progressbar')).toBeVisible();
		await pending.getByRole('button', { name: 'Cancel transfer', exact: true }).click();
		const confirmation = page.getByRole('dialog', { name: 'Cancel transfer?', exact: true });
		const canceled = page.waitForResponse((response) => response.url().endsWith('/transfers/cancel'));
		await confirmation.getByRole('button', { name: 'Cancel transfer', exact: true }).click();
		const cancellation = await canceled;
		expect(cancellation.status()).toBe(204);
		expect(cancellation.request().postDataJSON()).toEqual({ ids: [task.id] });
	} finally {
		fixture.releaseRead();
	}

	await center.getByRole('tab', { name: 'History', exact: true }).click();
	await expect(
		cards
			.filter({ has: page.getByRole('img', { name: 'Canceled', exact: true }) })
			.filter({ hasText: 'blocked.txt' }),
	).toBeVisible();
	await expect(readFile(join(fixture.directory, 'blocked.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
	await center.getByRole('button', { name: 'Collapse', exact: true }).click();

	// A client-side failure has no server record to remove via the state socket.
	const uploadRoute = '**/file?*';
	await page.route(uploadRoute, async (route) => {
		if (
			route.request().method() === 'PUT' &&
			new URL(route.request().url()).searchParams.get('path')?.endsWith('/qa-local-failure.txt')
		)
			await route.abort();
		else await route.continue();
	});
	try {
		await workspace
			.locator(
				'.workspace-tab-panel[data-state="active"] .workspace-files input[type=file]:not([webkitdirectory])',
			)
			.setInputFiles({
				name: 'qa-local-failure.txt',
				mimeType: 'text/plain',
				buffer: Buffer.from('disposable fixture'),
			});
		await workspace.getByRole('button', { name: 'Transfers', exact: true }).click();
		await center.getByRole('tab', { name: 'History', exact: true }).click();
		await expect(
			cards.filter({ has: page.getByRole('img', { name: 'Failed', exact: true }) }).filter({
				hasText: 'qa-local-failure.txt',
			}),
		).toBeVisible();
	} finally {
		await page.unroute(uploadRoute);
	}
	await clearHistory.click();
	await expect(center.getByText('No transfer history', { exact: true })).toBeVisible();
	await expect(cards).toHaveCount(0);
	await expect(clearHistory).toBeDisabled();
	await center.getByRole('button', { name: 'Collapse', exact: true }).click();
}
