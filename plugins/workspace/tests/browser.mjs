import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium, expect } from '@playwright/test';
import {
	applicationButton,
	expectRaisedEmptyState,
	expectWindowBackground,
} from '../../../scripts/browser-fixtures.mjs';
import { verifyConnectionActions, verifyProxyPicker } from '../../connections/tests/browser.mjs';
import { GoHost } from '../../../../host/tests/fixtures/go-host.ts';

const catalog = process.env.NEXUS_TEST_CATALOG;
assert.ok(catalog, 'Set NEXUS_TEST_CATALOG to the built local catalog.json');
const entries = JSON.parse(await readFile(catalog, 'utf8'));
const directory = await mkdtemp(join(tmpdir(), 'nexus-workspace-'));
const host = new GoHost(join(directory, 'data'));
const artifacts = new Map();
const repository = createServer((request, response) => {
	const blob = artifacts.get(request.url);
	if (!blob) return response.writeHead(404).end();
	response.end(blob);
});
let browser;
let peer;

function plugin(name) {
	return '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);
}

try {
	// Use the catalog's declared files and digests on an ephemeral loopback port.
	repository.listen(0, '127.0.0.1');
	await once(repository, 'listening');
	const base = 'http://127.0.0.1:' + repository.address().port;
	for (const { versions } of entries) {
		const [distribution] = versions[0].distributions;
		const path = '/' + basename(distribution.tarball);
		artifacts.set(path, await readFile(join(dirname(catalog), path)));
		distribution.tarball = base + path;
	}
	artifacts.set('/catalog.json', JSON.stringify(entries));

	// The peer echoes PTY bytes and serves an in-memory SFTP filesystem.
	const binary = join(directory, 'peer');
	execFileSync('go', ['build', '-mod=readonly', '-o', binary, './server'], {
		cwd: new URL('../../../../host/backend/integration/testdata/ssh/', import.meta.url),
	});
	peer = spawn(binary, [], { stdio: ['ignore', 'pipe', 'inherit'] });
	const lines = createInterface({ input: peer.stdout });
	const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(10_000) });
	lines.close();
	const fixture = JSON.parse(line);
	const origin = await host.start();
	browser = await chromium.launch();
	const page = await browser.newPage({
		baseURL: origin,
		hasTouch: true,
		locale: 'en-US',
		viewport: { width: 1440, height: 900 },
	});
	page.setDefaultTimeout(15_000);
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));

	async function request(path, data) {
		const response = await page.request.fetch(path, { method: data ? 'POST' : 'GET', data });
		assert.ok(response.ok(), path + ' HTTP ' + response.status());
		return response.json();
	}

	await request('/api/auth/initialize', { username: 'fixture', password: randomUUID() });
	const market = plugin('marketplace');
	const source = await request(market + '/repositories', { url: base + '/catalog.json' });
	for (const id of ['@nexus-terminal/workspace', '@nexus-terminal/file-manager']) {
		const entry = entries.find((item) => item.id === id);
		const plan = await request(market + '/manager/install-plan', {
			kind: 'repository',
			repositoryId: source.id,
			pluginId: id,
			version: entry.versions[0].package.version,
		});
		assert.deepEqual(plan.blockers, []);
		const operation = await request(market + '/manager/install', { target: plan.target, revision: plan.revision });
		await expect
			.poll(
				async () => {
					const record = await request(market + '/manager/operations/' + operation.id);
					return record.state;
				},
				{ timeout: 60_000 },
			)
			.toBe('succeeded');
	}

	for (const title of ['Credentials', 'Connections', 'Remote Terminal', 'File Manager']) {
		await page.goto('/');
		await applicationButton(page, title).click();
		const empty = page.locator('[data-window-id] [data-ui="empty-state"]');
		await expect(empty).toBeVisible();
		await expect(empty.getByRole('button')).toHaveCount(title === 'Connections' ? 2 : 1);
		for (const width of [320, 1440]) {
			await page.setViewportSize({ width, height: 900 });
			await expectWindowBackground(empty);
			await expectRaisedEmptyState(empty);
			await expect.poll(() => empty.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		}
	}

	const credential = await request(plugin('credentials') + '/credentials', {
		credential: { type: 'password', name: 'Fixture', username: fixture.username, password: fixture.password },
	});
	await request(plugin('connections') + '/connections', {
		connection: {
			type: 'ssh',
			name: 'Local Fixture',
			host: fixture.host,
			port: fixture.port,
			credentialId: credential.id,
		},
	});

	await request(plugin('connections') + '/connections', {
		connection: { type: 'ssh', name: 'Without key', host: fixture.host, port: fixture.port, credentialId: null },
	});

	const duplicatePorts = [2222, 2223];
	for (const port of duplicatePorts) {
		await request(plugin('connections') + '/connections', {
			connection: { type: 'ssh', name: 'Duplicate', host: fixture.host, port, credentialId: credential.id },
		});
	}

	await verifyConnectionActions(page, duplicatePorts.length);
	await verifyProxyPicker(page);

	async function verifyConnectionLabels(view) {
		for (const port of duplicatePorts) {
			const name = `Duplicate · ${fixture.host}:${port}`;
			await expect(view.getByRole('button', { name, exact: true })).toBeVisible();
		}
	}

	async function open(title) {
		await page.goto('/');
		await applicationButton(page, title).click();
		await verifyConnectionLabels(page);
		await page.getByText('Local Fixture', { exact: true }).first().click();
	}

	const edit = page.getByRole('dialog', { name: 'Edit connection' });
	const credentialSelect = edit.getByRole('combobox', { name: 'Credential', exact: true });

	async function verifyBackgroundMotion() {
		const frame = page.frameLocator('.workspace-terminal-frame .workspace-background-frame').locator('body');
		const settings = plugin('settings') + '/preferences';

		const update = async (data) => assert.ok((await page.request.patch(settings, { data })).ok());

		const check = (rate, state) =>
			expect
				.poll(() =>
					frame.evaluate(() => {
						const animation = document.getAnimations()[0];
						return animation && [animation.playbackRate, animation.playState];
					}),
				)
				.toEqual([rate, state]);

		await update({ animationSpeed: 0.5 });
		await check(0.5, 'running');
		await update({ motionEffects: false });
		await check(0.5, 'paused');
		await update({ animationSpeed: 2, motionEffects: true });
		await check(2, 'running');
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await check(2, 'paused');
		await page.emulateMedia({ reducedMotion: 'no-preference' });
		await update({ animationSpeed: 1.2 });
		await check(1.2, 'running');
	}

	async function verifyBackgroundPreviews() {
		await page.getByRole('button', { name: 'Terminal settings', exact: true }).click();
		await page.getByRole('tab', { name: 'Background', exact: true }).click();
		const grid = page.locator('.workspace-background-preset-grid');
		const stages = grid.locator('.workspace-background-preset-stage');
		const frames = grid.locator('iframe');
		await expect(stages).toHaveCount(20);
		const poster = stages.first().locator('.workspace-background-image');
		await expect(poster).toHaveCSS('background-image', /^url\("data:image\/webp/u);
		await expect(frames).toHaveCount(0);
		await stages.first().hover();
		await expect(frames).toHaveCount(1);
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await expect(frames).toHaveCount(0);
		await expect(poster).toBeVisible();
		await page.emulateMedia({ reducedMotion: 'no-preference' });
		await expect(frames).toHaveCount(1);
		await page.mouse.move(0, 0);
		await expect(frames).toHaveCount(0);
		await stages.last().scrollIntoViewIfNeeded();
		await expect(stages.last().locator('iframe')).toHaveCount(1);
		await page.keyboard.press('Escape');
		await expect(grid).toBeHidden();
		await expect(frames).toHaveCount(0);
	}

	async function terminalInput() {
		const appearance = plugin('workspace') + '/appearance';
		const previous = await request(appearance);

		const setBackground = async (version, value) => {
			const response = await page.request.patch(appearance + '/settings', { data: { version, value } });
			assert.ok(response.ok(), 'appearance ' + response.status());
			return response.json();
		};

		const applied = await setBackground(previous.version, {
			...previous.settings,
			enabled: true,
			animation: true,
			preset: 'preset:neonCubes',
		});
		await page.goto('/');
		await applicationButton(page, 'Remote Terminal').click();
		const testButton = page.getByRole('button', { name: /^Test connection · Local Fixture ·/u });
		const fixtureCard = page.locator('[data-ui="card"]').filter({ has: testButton });
		const connect = fixtureCard.locator('[data-ui-part="card-title-end"]');
		await expect(connect).toBeVisible();
		await expect(testButton).toHaveAttribute('data-appearance', 'ghost');
		const testBounds = await testButton.boundingBox();
		const connectBounds = await connect.boundingBox();
		assert.ok(testBounds.x + testBounds.width < connectBounds.x);
		await testButton.click();
		await expect(page.locator('.fingerprint-rows code')).toHaveAttribute('aria-label', fixture.fingerprint);
		await expect(page.getByRole('button', { name: 'Always trust' })).toBeVisible();
		const tested = page.waitForResponse(
			(r) => r.url().endsWith('/sessions/test') && r.request().method() === 'POST',
		);
		await page.getByRole('button', { name: 'Trust once' }).click();
		assert.equal((await (await tested).json()).result.state, 'tested');
		await expect(testButton).toBeEnabled();
		const notice = page.locator('.ui-toast__message').filter({ hasText: 'SSH test passed for Local Fixture' });
		await expect(notice).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(notice).toHaveCount(0);
		assert.equal((await request(plugin('workspace') + '/sessions')).items.length, 0);
		await connect.click();
		await expect(page.locator('.fingerprint-rows code')).toHaveAttribute('aria-label', fixture.fingerprint);
		await page.getByRole('button', { name: 'Trust and connect' }).click();
		await expect(page.locator('.xterm-rows')).toContainText('fixture$');
		await page.locator('.xterm-screen').click();
		await verifyBackgroundMotion();
		await verifyBackgroundPreviews();
		await page.locator('.xterm-screen').click();
		await setBackground(applied.version, previous.settings);
		await page.keyboard.type('EchoTest123');
		await expect(page.locator('.xterm-rows')).toContainText('EchoTest123');
		console.log('Terminal output and input echo verified');

		// Exercise the actual xterm provider without opening an external site.
		const link = base + '/test';
		artifacts.set('/test', 'local terminal link');
		await page.keyboard.type(' ' + link + ' ');
		const row = page.locator('.xterm-rows > div').filter({ hasText: link }).first();
		await expect(row).toBeVisible();
		const point = await row.evaluate((el) => {
			const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
			let node;
			while ((node = walker.nextNode())) {
				const index = node.data.indexOf('http://');
				if (index < 0) continue;
				const range = document.createRange();
				range.setStart(node, index + 2);
				range.setEnd(node, index + 3);
				const box = range.getBoundingClientRect();
				return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
			}
		});
		assert.ok(point);
		const opened = [];
		page.context().on('page', (tab) => opened.push(tab));
		for (const pointer of [page.mouse, page.touchscreen]) {
			const destination = page.context().waitForEvent('page', { timeout: 5000 });
			await (pointer === page.mouse
				? page.mouse.click(point.x, point.y)
				: page.touchscreen.tap(point.x, point.y));
			const tab = await destination;
			await expect(tab).toHaveURL(link);
			await expect(tab.locator('body')).toContainText('local terminal link');
			await tab.close();
		}
		await page.touchscreen.tap(point.x - 110, point.y);
		console.log('Terminal mouse and touch links verified');

		await page.keyboard.press('Control+f');
		const query = page.locator('.workspace-terminal-search input');
		const textarea = page.locator('.workspace-terminal .xterm-helper-textarea');
		await expect(query).toBeFocused();
		await expect(textarea).toBeDisabled();
		await query.fill('EchoTest');
		await page.locator('.xterm-screen').click();
		await page.keyboard.type('OnlyInSearch');
		await expect(query).toHaveValue('EchoTestOnlyInSearch');
		await query.press('Escape');
		await expect(textarea).toBeFocused();
		await page.keyboard.type('BackInShell');
		await expect(page.locator('.xterm-rows')).toContainText('BackInShell');
		await expect(page.locator('.xterm-rows')).not.toContainText('OnlyInSearch');
		assert.equal(opened.length, 2);
		console.log('Terminal search isolates input until explicitly closed');

		// The loopback PTY echoes the escape sequence into xterm. Dismiss the
		// request without granting clipboard permissions to this context.
		await page.keyboard.insertText('\x1b]52;c;TmV4dXM=\x07');
		await page.getByRole('button', { name: 'Review copy request' }).click();
		const copyRequest = page.getByRole('dialog', { name: 'Copy remote text to your clipboard?' });
		await expect(copyRequest.locator('.workspace-copy-source')).toContainText('Local Fixture');
		await expect(copyRequest.locator('.workspace-copy-preview')).toHaveText('Nexus');
		await copyRequest.getByRole('button', { name: 'Cancel', exact: true }).last().click();
		await expect(copyRequest).toHaveCount(0);
		await expect(page.locator('.workspace-copy-request')).toHaveCount(0);
		console.log('OSC 52 source, preview and cancellation verified');
	}

	async function editTerminalLayout() {
		const action = (name) => page.getByRole('button', { name, exact: true });

		const tools = page.locator('.workspace-file-tools:visible');
		await expect(tools).toBeVisible();
		await expect(action('Files')).toHaveCount(0);

		// A touch release must clear the divider without waiting for another tap.
		for (const direction of ['horizontal', 'vertical']) {
			const divider = page
				.locator('.workspace-dock-theme .dv-' + direction + ' > .dv-sash-container > .dv-sash:visible')
				.first();
			await divider.tap();
			await divider.evaluate(async (element) => {
				// Releasing a tap can cancel the press transition before it finishes.
				await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
			});
			await expect(divider).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
		}

		// A 320px touch pane has 300px left after horizontal padding.
		const checkToolbar = async () => {
			for (const [width, rows] of [
				[300, 1],
				[210, 2],
			]) {
				const geometry = await tools.evaluate((bar, width) => {
					const original = bar.style.inlineSize;
					try {
						bar.style.inlineSize = width + 'px';
						const buttons = [...bar.querySelectorAll('button')];
						const style = getComputedStyle(buttons[0]);
						return {
							count: buttons.length,
							rows: new Set(buttons.map((button) => button.offsetTop)).size,
							overflow: bar.scrollWidth > bar.clientWidth,
							border: style.borderTopWidth !== '0px' && style.borderTopColor !== 'rgba(0, 0, 0, 0)',
						};
					} finally {
						bar.style.inlineSize = original;
					}
				}, width);
				assert.deepEqual(geometry, { count: 12, rows, overflow: false, border: true });
			}
		};

		await checkToolbar();
		await page.locator('[data-status-metric="cpu"]:visible').click();
		const ranges = page.getByRole('group', { name: 'History time range' });
		await expect(ranges).toBeVisible();
		const bounds = await ranges.boundingBox();
		assert.ok(bounds && bounds.width <= 159 && bounds.height <= 23);
		for (const minutes of [1, 5, 10, 30]) {
			const range = ranges.getByRole('button', { name: minutes + ' min', exact: true });
			await range.tap();
			await expect(range).toHaveAttribute('aria-pressed', 'true');
		}
		await action('Close history').click();
		const edit = action('Edit layout');
		const layoutPath = plugin('workspace') + '/layouts/wide';
		const previous = await request(layoutPath);
		const writes = [];

		const recordWrite = (req) => {
			if (req.method() === 'PUT' && req.url().endsWith(layoutPath)) writes.push(req.postDataJSON());
		};

		page.on('request', recordWrite);
		await edit.click();
		await checkToolbar();
		const metric = page.locator('[data-status-metric="cpu"]:visible');

		const sizes = () =>
			metric.evaluate((row) => [
				parseFloat(getComputedStyle(row.querySelector('.metric-name')).fontSize),
				row.querySelector('.metric-icon').offsetWidth,
				row.querySelector('.metric-track').offsetHeight,
			]);

		await expect(metric).toBeVisible();
		const small = await sizes();
		const searchTool = tools.locator('[data-action="search"]');
		await searchTool.tap();
		await expect(searchTool).toHaveAttribute('data-hidden', 'true');
		await tools.locator('[data-action="upload"]').press('ArrowRight');
		await action('Remove Quick commands').click();
		await expect(action('Remove Quick commands')).toHaveCount(0);
		await expect.poll(async () => (await sizes()).every((value, index) => value > small[index])).toBe(true);
		await action('Cancel layout editing').click();
		await expect(page.locator('.workspace-layout-edit-bar')).toHaveCount(0);
		await expect(tools.locator('button').first()).toHaveAccessibleName('Upload files');
		await expect(page.locator('[data-pane="commands"]:visible')).toHaveCount(1);
		await expect(tools.locator('.workspace-file-search-trigger')).toBeVisible();
		assert.deepEqual(await request(layoutPath), previous);
		assert.deepEqual(writes, []);
		await edit.click();
		await expect(action('Cancel layout editing')).toBeVisible();
		await expect.poll(sizes).toEqual(small);
		await expect(action('Remove Terminal')).toHaveCount(0);
		await action('Remove Quick commands').click();
		await action('Add module').click();
		const commands = page.getByRole('menuitem', { name: 'Quick commands' });
		await expect(commands.locator('svg')).toBeVisible();
		await commands.click();
		await expect(action('Remove Quick commands')).toBeVisible();
		const upload = tools.locator('[data-action="upload"]');
		await tools.evaluate((bar) => (bar.style.inlineSize = '210px'));
		const target = await tools.locator('[data-action="fromTerminal"]').boundingBox();
		const origin = await upload.boundingBox();
		assert.ok(target && origin && target.y > origin.y);
		await upload.hover();
		await page.mouse.down();
		try {
			await page.mouse.move(target.x + target.width * 0.8, target.y + target.height / 2, { steps: 22 });
			await expect
				.poll(() => tools.locator('.file-tool-target').evaluate((item) => item.getBoundingClientRect().y))
				.toBeGreaterThan(origin.y);
		} finally {
			await page.mouse.up();
		}
		await expect.poll(async () => (await upload.boundingBox())?.y).toBeGreaterThan(origin.y);
		await tools.evaluate((bar) => bar.style.removeProperty('inline-size'));
		await expect(tools.locator('button').first()).toHaveAttribute('data-action', 'uploadDirectory');
		await expect(tools.locator('[data-hidden]')).toHaveCount(0);
		await searchTool.click();
		await expect(searchTool).toHaveAttribute('data-hidden', 'true');
		await page.locator('.workspace-layout-edit-bar').getByRole('button', { name: 'Save', exact: true }).click();
		await expect(tools.locator('button').first()).toHaveAccessibleName('Upload folder');
		await expect
			.poll(async () => (await request(plugin('workspace') + '/layouts/wide')).layout?.fileToolbar?.order?.[0])
			.toBe('uploadDirectory');
		await expect(tools.locator('.workspace-file-search-trigger')).toHaveCount(0);
		assert.deepEqual((await request(layoutPath)).layout.fileToolbar.hidden, ['search']);
		page.off('request', recordWrite);
		assert.equal(writes.length, 1);
	}

	async function editStandaloneToolbar() {
		const tools = page.locator('.workspace-file-tools:visible');
		await expect(tools.locator('button').first()).toHaveAccessibleName('Upload files');
		const search = tools.locator('.workspace-file-search-trigger');
		const field = page.locator('.workspace-file-header:visible').getByRole('searchbox');
		// The global notification layer handles Escape before the file panel.
		await expect(page.locator('[data-ui="toast"]')).toHaveCount(0, { timeout: 12000 });
		await search.click();
		await expect(field).toBeFocused();
		await field.press('Escape');
		await expect(search).toBeFocused();
		const edit = page.getByRole('button', { name: 'Edit toolbar', exact: true });
		const done = page.getByRole('button', { name: 'Done', exact: true });
		const path = plugin('file-manager') + '/preferences/toolbar';
		await edit.click();
		const refresh = tools.locator('[data-action="refresh"]');
		await refresh.press('ArrowLeft');
		await refresh.press('ArrowLeft');
		await tools.locator('[data-action="search"]').press('Space');
		await done.click();
		await expect(tools.locator('button').first()).toHaveAccessibleName('Refresh directory');
		await expect(search).toHaveCount(0);
		const saved = await request(path);
		assert.equal(saved.order[0], 'refresh');
		assert.deepEqual(saved.hidden, ['search']);
		const pane = page.locator('.workspace-files:visible');
		await pane.press('Control+f');
		await expect(field).toBeFocused();
		await field.press('Escape');
		await expect(pane).toBeFocused();
		await edit.click();
		await page.getByRole('button', { name: 'Reset toolbar', exact: true }).click();
		await done.click();
		await expect(search).toBeVisible();
		assert.deepEqual(await request(path), { order: [], hidden: [] });
		const terminal = (await request(plugin('workspace') + '/layouts/wide')).layout.fileToolbar;
		assert.equal(terminal.order[0], 'uploadDirectory');
		assert.deepEqual(terminal.hidden, ['search']);
	}

	async function terminalSessions() {
		// A single desktop window owns independent terminals. The fixture echoes bytes
		// verbatim, so the rendered rows are an end-to-end check of the active PTY.
		const region = page.getByRole('region', { name: 'Remote Terminal', exact: true });
		const current = region.locator('.workspace-tab-panel[data-state="active"]');
		const tabs = region.getByRole('tab');
		const newTab = region.getByRole('button', { name: 'New session', exact: true });
		await newTab.click();
		await page.getByText('Without key', { exact: true }).filter({ visible: true }).click();
		await expect(edit).toBeVisible();
		await expect(page.locator('.application-window:visible')).toHaveCount(1);
		await credentialSelect.click();
		await expect(page.getByRole('listbox')).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(page.getByRole('listbox')).toHaveCount(0);
		await expect(edit.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Without key');
		await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
		await expect(edit).toHaveCount(0);
		await expect(page.getByText('Without key', { exact: true })).toBeVisible();
		await expect(region.locator('.workspace-tab-panel')).toHaveCount(1);
		console.log('Missing credential opens a single editor; cancel returns to the source');

		for (const mark of ['SecondTab', 'ThirdTab']) {
			if (mark === 'ThirdTab') await newTab.click();
			await page.getByText('Local Fixture', { exact: true }).filter({ visible: true }).last().click();
			await expect(current.locator('.xterm-rows')).toContainText('fixture$');
			await current.locator('.xterm-screen').click();
			await page.keyboard.type(mark);
			await expect(current.locator('.xterm-rows')).toContainText(mark);
			await expect(current.locator('.xterm-rows')).not.toContainText('BackInShell');
		}
		await expect(tabs).toHaveCount(3);
		const labels = await tabs.allInnerTexts();
		assert.equal(new Set(labels).size, 3);
		for (const [index, text] of [
			[0, 'BackInShell'],
			[2, 'ThirdTab'],
			[1, 'SecondTab'],
		]) {
			await tabs.nth(index).click();
			await expect(current.locator('.xterm-rows')).toContainText(text);
		}
		await region.getByRole('button', { name: 'Close tab ' + labels[1], exact: true }).click();
		await expect(tabs).toHaveCount(2);
		await expect(tabs.nth(1)).toHaveText(labels[2]);
		await expect(current.locator('.xterm-rows')).toContainText('ThirdTab');
		await region.getByRole('button', { name: 'Minimize', exact: true }).click();
		await expect(region).toBeHidden();
		await applicationButton(page, 'Remote Terminal').click();
		await expect(current.locator('.xterm-rows')).toContainText('ThirdTab');
		await region.getByRole('button', { name: 'Close application', exact: true }).click();
		await expect(region).toHaveCount(0);
		console.log('Three same-name sessions, independent input, recent tab selection and minimize/restore verified');
	}

	async function repeatedUploads() {
		const name = 'repeated-upload.txt';
		const center = page.locator('.workspace-transfer-center');
		const dialog = page.getByRole('dialog', { name: 'File already exists', exact: true });
		const active = center.getByRole('tab', { name: 'Active' });
		const history = center.getByRole('tab', { name: 'History' });

		async function checkResult(state) {
			await expect(active).toHaveAttribute('aria-selected', 'true');
			await expect(center.locator('.workspace-transfer-task:visible')).toHaveCount(0);
			await history.click();
			const latest = center.locator('.workspace-transfer-task:visible').filter({ hasText: name }).first();
			await expect(latest.getByRole('img', { name: state, exact: true })).toBeVisible();
		}

		async function upload(text) {
			const [chooser] = await Promise.all([
				page.waitForEvent('filechooser'),
				page.getByRole('button', { name: 'Upload files', exact: true }).click(),
			]);
			await chooser.setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
		}

		// Hold the first request so a completion-only notification cannot pass this check.
		const release = Promise.withResolvers();
		const uploads = /\/uploads\?/u;
		await page.route(
			uploads,
			async (route) => {
				await release.promise;
				await route.continue();
			},
			{ times: 1 },
		);
		let request;
		try {
			const [first] = await Promise.all([page.waitForRequest(uploads), upload('initial')]);
			request = new URL(first.url());
			await expect(center).toBeVisible();
			await expect(active).toHaveAttribute('aria-selected', 'true');
			await expect(center.getByRole('button', { name, exact: true })).toBeVisible();
			await expect(center).toContainText('Sent locally');
			await expect(center).toContainText('Written remotely 0 / 7 B');
			await expect(center).not.toContainText('Queued');
			await expect(center.locator('[data-detail]')).toHaveCount(0);
		} finally {
			release.resolve();
		}
		await checkResult('Completed');
		const path =
			request.pathname.replace(/\/uploads$/u, '/file') +
			'?path=' +
			encodeURIComponent(request.searchParams.get('path'));

		async function checkRemote(text) {
			const file = await page.request.get(path);
			assert.equal(file.status(), 200);
			assert.equal(await file.text(), text);
		}

		await checkRemote('initial');
		await center.getByRole('button', { name: 'Collapse', exact: true }).click();
		await expect(center).toBeHidden();
		await upload('discard');
		await expect(dialog).toContainText(name);
		await dialog.getByRole('button', { name: 'Skip', exact: true }).click();
		await checkResult('Skipped');
		await checkRemote('initial');
		await upload('replacement');
		await expect(dialog).toContainText(name);
		await dialog.getByRole('button', { name: 'Overwrite', exact: true }).click();
		await checkResult('Completed');
		await checkRemote('replacement');

		// Drop the decision while keeping the transfer socket online.
		await upload('discard-again');
		await expect(dialog).toContainText(name);
		await page.route(/\/transfers\/[^/]+\/skip$/u, (route) => route.abort(), { times: 1 });
		const [checked] = await Promise.all([
			page.waitForResponse(/\/transfers\/[^/]+$/u),
			dialog.getByRole('button', { name: 'Skip', exact: true }).click(),
		]);
		assert.equal((await checked.json()).state, 'conflict');
		await expect(dialog).toContainText(name);
		await dialog.getByRole('button', { name: 'Skip', exact: true }).click();
		await checkResult('Skipped');
		await checkRemote('replacement');
		await center.getByRole('button', { name: 'Collapse', exact: true }).click();
		await expect(center).toBeHidden();
		console.log('Upload progress before acknowledgement, skip, repeat conflict and overwrite verified');
	}

	async function fileEditing() {
		const editor = page.locator('.monaco-editor .view-lines');

		async function openFile(text) {
			await open('File Manager');
			await page.getByText('readme.txt', { exact: true }).first().dblclick();
			await expect(editor).toContainText(text, { timeout: 15_000 });
		}

		await applicationButton(page, 'File Manager').click();
		await page.getByText('Without key', { exact: true }).first().click();
		await expect(edit).toBeVisible();
		await expect(page.locator('.application-window:visible')).toHaveCount(1);
		await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
		await expect(edit).toHaveCount(0);
		await expect(page.locator('.file-manager-app')).toBeVisible();
		await page.getByText('Without key', { exact: true }).first().click();
		await credentialSelect.click();
		await page.getByRole('option', { name: /Fixture/ }).click();
		await edit.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(edit).toHaveCount(0);
		const trust = page.getByRole('button', { name: 'Trust and connect', exact: true });
		const readme = page.getByText('readme.txt', { exact: true }).first();
		await expect(trust.or(readme).first()).toBeVisible();
		if (await trust.isVisible()) {
			await expect(page.locator('.fingerprint-rows code')).toHaveAttribute('aria-label', fixture.fingerprint);
			await trust.click();
		}
		await expect(readme).toBeVisible();
		await expect(page.locator('.application-window:visible')).toHaveCount(1);
		console.log('Credential selection, save and automatic SFTP continuation verified');
		await repeatedUploads();
		await editStandaloneToolbar();
		const pathInput = page.getByRole('combobox', { name: 'Remote path' });
		const current = await pathInput.inputValue();
		assert.ok(current);
		await pathInput.click();
		const entry = page.getByRole('option', { name: current, exact: true });
		await expect(entry).toBeVisible();
		await entry.click({ button: 'right' });
		const remove = page.getByRole('menuitem', { name: 'Remove from history' });
		await expect(remove).toBeVisible();
		await remove.click();
		await expect(pathInput).toBeFocused();
		await expect(entry).toHaveCount(0);
		// Save and upload error notifications handle Escape before a focused control.
		await expect(page.locator('[data-ui="toast"]')).toHaveCount(0, { timeout: 12000 });
		await pathInput.fill('/draft');
		await pathInput.press('Escape');
		await expect(pathInput).toHaveValue(current);
		await expect(pathInput).toHaveAttribute('aria-expanded', 'false');
		await expect(readme).toBeVisible();
		console.log('Path history removal keeps focus and Escape restores the remote path');
		await openFile('Nexus');
		await expect(page.locator('.file-preview__save')).toBeDisabled();
		await expect(page.locator('.file-preview__encoding')).toBeVisible();
		await expect(
			page.locator('.file-preview__file-action').and(page.getByRole('button', { name: 'Download' })),
		).toBeVisible();
		await editor.click();
		await page.keyboard.press('Control+a');
		await page.keyboard.type('Nexus Playground');
		await expect(page.locator('.file-preview__save')).toBeEnabled();
		// Closing the source must focus the dirty preview and keep its SFTP session alive.
		const sourceWindow = page.locator('.application-window').filter({ has: page.locator('.file-manager-app') });
		const preview = page.locator('.application-window').filter({ has: editor });
		await sourceWindow.getByRole('button', { name: 'Close application', exact: true }).press('Enter');
		await expect(preview).toHaveClass(/is-focused/);
		await expect(sourceWindow).toBeVisible();
		await editor.click();

		const nextSave = () =>
			page.waitForResponse(
				(response) =>
					response.request().method() === 'PUT' && new URL(response.url()).pathname.endsWith('/text'),
			);

		const saved = nextSave();
		await page.keyboard.press('Control+s');
		assert.equal((await saved).status(), 200);
		await expect(page.locator('.file-preview__save')).toBeDisabled();
		await openFile('Nexus Playground');

		async function reopenAs(name) {
			const request = page.waitForResponse((response) => {
				const url = new URL(response.url());
				return (
					response.request().method() === 'GET' &&
					url.pathname.endsWith('/text') &&
					url.searchParams.get('encoding') === name.toLowerCase()
				);
			});
			await page.locator('.file-preview__encoding').click();
			await page.getByRole('option', { name, exact: true }).click();
			const response = await request;
			assert.equal(response.status(), 200);
			assert.match(new URL(response.url()).searchParams.get('expectedHash'), /^[a-f0-9]{64}$/u);
			await expect(page.locator('.file-preview__encoding')).toHaveText(name);
		}

		await reopenAs('GBK');
		await editor.click();
		await page.keyboard.press('Control+a');
		await page.keyboard.insertText('中文测试');
		const legacySave = nextSave();
		await page.keyboard.press('Control+s');
		const legacy = await legacySave;
		assert.equal(legacy.status(), 200);
		assert.equal((await legacy.json()).size, 8);
		await expect(page.locator('.file-preview__save')).toBeDisabled();
		await reopenAs('GB18030');
		await expect(editor).toContainText('中文测试');
		await reopenAs('GBK');
		await editor.click();
		await page.keyboard.press('Control+End');
		await page.keyboard.insertText('😀');
		const rejected = nextSave();
		await page.keyboard.press('Control+s');
		assert.equal((await (await rejected).json()).code, 'WORKSPACE_TEXT_UNREPRESENTABLE');
		await expect(editor).toContainText('中文测试😀');
		await page.getByRole('button', { name: 'Save with encoding', exact: true }).click();
		const dialog = page.getByRole('dialog', { name: 'Save with encoding' });
		await expect(dialog.getByRole('combobox')).toHaveText('UTF-8');
		const utf8Save = nextSave();
		await dialog.getByRole('button', { name: 'Save', exact: true }).click();
		assert.equal((await (await utf8Save).json()).encoding, 'utf-8');
		await expect(page.locator('.file-preview__save')).toBeDisabled();
		await openFile('中文测试😀');
		console.log('SFTP editing, GBK reopen, rejected save and UTF-8 retry verified');
	}

	async function mobileTerminal() {
		// Keep mobile independent of the desktop's windows and local layout.
		await page.request
			.patch(plugin('settings') + '/preferences', { data: { theme: 'dark', locale: 'en', motionEffects: false } })
			.then((r) => assert.ok(r.ok()));
		const mobile = await browser.newPage({
			baseURL: origin,
			locale: 'en-US',
			hasTouch: true,
			isMobile: true,
			viewport: { width: 390, height: 844 },
			storageState: await page.context().storageState(),
		});
		mobile.setDefaultTimeout(10_000);
		mobile.on('pageerror', (e) => errors.push(e.message));
		const fileCalls = [];
		const sent = [];
		mobile.on('request', (r) => {
			const path = decodeURIComponent(new URL(r.url()).pathname);
			if (path.includes('/file-manager/sessions/')) fileCalls.push(path.split('/').at(-1));
		});
		mobile.on('websocket', (socket) => {
			if (!new URL(socket.url()).pathname.endsWith('/terminal')) return;
			socket.on('framesent', ({ payload }) => {
				if (typeof payload !== 'string') return;
				const frame = JSON.parse(payload);
				if (frame.type === 'input') sent.push(frame.data);
			});
		});
		await mobile.goto('/');
		await expect(mobile.locator('html')).toHaveAttribute('data-ui-mode', 'dark');
		await expect(mobile.locator('.dock-region')).toBeAttached();
		await applicationButton(mobile, 'Remote Terminal').tap();
		await verifyConnectionLabels(mobile);
		await mobile.getByText('Local Fixture', { exact: true }).first().tap();
		const screen = mobile.locator('.xterm-screen:visible');
		const output = mobile.locator('.xterm-rows:visible');
		await expect(output).toContainText('fixture$');
		const title = mobile.locator('.application-window__titlebar:visible');
		const tools = mobile.locator('.workspace-navigation:visible');
		const fileButton = tools.getByRole('button', { name: 'Files', exact: true });
		const more = title.getByRole('button', { name: 'More actions', exact: true });
		const settings = title.getByRole('button', { name: 'Terminal settings', exact: true });
		const tab = title.getByRole('tab', { name: 'Local Fixture' });
		for (const width of [320, 390, 639, 640, 699, 700, 960, 390]) {
			await mobile.setViewportSize({ width, height: width >= 640 ? 390 : 780 });
			await expect(title.getByRole('button', { name: 'Minimize', exact: true })).toBeVisible();
			await expect(title.getByRole('button', { name: 'Close application', exact: true })).toBeVisible();
			await expect(title.getByRole('button', { name: 'Terminal connection status' })).toBeVisible();
			await expect(tab).toBeInViewport({ ratio: 0.95 });
			if (width < 700) {
				await expect(more).toBeVisible();
				await expect(settings).toHaveCount(0);
			} else if (width === 960) {
				const surface = mobile.locator('.workspace-surface:visible');
				if ((await surface.evaluate((el) => el.clientWidth)) < 700) {
					await expect(more).toBeVisible();
					await title.getByRole('button', { name: 'Maximize', exact: true }).tap();
				}
				await expect.poll(() => surface.evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(700);
				await expect(settings).toBeVisible();
				await expect(more).toHaveCount(0);
			}
			if (width < 640) {
				await expect(title.getByRole('button', { name: 'Maximize', exact: true })).toHaveCount(0);
				await expect(title.getByRole('button', { name: 'New session' })).toBeVisible();
				await expect(fileButton).toBeVisible();
				await expect(tools.getByRole('button', { name: 'New session' })).toHaveCount(0);
				assert.ok(await title.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
			}
		}
		await more.tap();
		const menu = mobile.getByRole('menu');
		for (const name of ['Transfers', 'Edit layout', 'Terminal settings'])
			await expect(menu.getByRole('menuitem', { name, exact: true })).toBeVisible();
		await menu.getByRole('menuitem', { name: 'Terminal settings' }).tap();
		const appearance = mobile.getByRole('dialog', { name: 'Terminal settings' });
		await expect(appearance).toBeVisible();
		await appearance.getByRole('button', { name: 'Close', exact: true }).first().tap();
		await expect(appearance).toHaveCount(0);
		assert.deepEqual(fileCalls, []);
		const touch = await mobile.context().newCDPSession(mobile);
		const bounds = await screen.boundingBox();
		assert.ok(bounds);
		const x = bounds.x + bounds.width / 2,
			y = bounds.y + bounds.height / 2;
		for (const [type, offset] of [
			['touchStart', 0],
			['touchMove', -16],
			['touchMove', -80],
			['touchEnd', 0],
		]) {
			await touch.send('Input.dispatchTouchEvent', {
				type,
				touchPoints: type === 'touchEnd' ? [] : [{ x, y: y + offset }],
			});
		}
		const input = mobile.locator('.xterm-helper-textarea:visible');
		await expect(input).not.toBeFocused();

		const fontSize = () => output.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));

		const initialSize = await fontSize();
		// Consecutive wheel events must not keep cancelling the pending fit.
		const sizes = await screen.evaluate(async (el) => {
			const rendered = [];
			for (const deltaY of [-72, -72, 72, 72]) {
				el.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY, bubbles: true, cancelable: true }));
				await new Promise(requestAnimationFrame);
				rendered.push(parseFloat(getComputedStyle(el.querySelector('.xterm-rows')).fontSize));
			}
			return rendered;
		});
		assert.deepEqual(sizes, [initialSize + 1, initialSize + 2, initialSize + 1, initialSize]);

		async function pinch(start, end) {
			for (const distance of [start, (start + end) / 2, end, 0]) {
				await touch.send('Input.dispatchTouchEvent', {
					type: !distance ? 'touchEnd' : distance === start ? 'touchStart' : 'touchMove',
					touchPoints: distance
						? [
								{ x: x - distance, y, id: 0 },
								{ x: x + distance, y, id: 1 },
							]
						: [],
				});
			}
		}

		await pinch(48, 72);
		await expect.poll(fontSize).toBeGreaterThan(initialSize);
		await expect(input).not.toBeFocused();
		await screen.tap();
		await expect(input).toBeFocused();
		await pinch(72, 48);
		await touch.detach();
		await expect.poll(fontSize).toBe(initialSize);
		await expect(input).toBeFocused();
		await mobile.keyboard.type('Touch123');
		await expect(output).toContainText('Touch123');
		assert.ok(sent.join('').includes('Touch123'));

		// With resizes-content the system keyboard shrinks both viewports.
		// It must neither open nor collapse the user's two-row keyboard.
		const keyboard = tools.getByRole('button', { name: 'Keyboard', exact: true });
		const keys = mobile.locator('.workspace-keyboard:visible');
		const fn = keys.locator('[data-key="fn"]');
		await mobile.setViewportSize({ width: 390, height: 461 });
		await expect(keyboard).toBeVisible();
		await expect(keys).toHaveCount(0);
		await keyboard.tap();
		await expect(input).toBeFocused();
		await expect(keys.getByRole('button', { name: 'Home', exact: true })).toBeVisible();
		await expect(keys.locator('.workspace-keyboard-row')).toHaveCount(2);
		const height = await keys.evaluate((el) => el.offsetHeight);
		await fn.tap();
		for (const h of [780, 461]) {
			await mobile.setViewportSize({ width: 390, height: h });
			await expect(keyboard).toBeVisible();
			await expect(keys.locator('[data-key="f12"]')).toBeVisible();
			assert.equal(await keys.evaluate((el) => el.offsetHeight), height);
		}
		await fn.tap();
		await keys.getByRole('button', { name: 'Tab', exact: true }).tap();
		await expect.poll(() => sent.join('').split('\t').length).toBe(2);
		await keyboard.tap();
		await expect(keys).toHaveCount(0);
		await mobile.setViewportSize({ width: 390, height: 780 });
		await expect(keys).toHaveCount(0);
		await tools.getByRole('button', { name: 'Find in terminal' }).tap();
		const search = mobile.locator('.workspace-terminal-search input');
		await expect(search).toBeFocused();
		await search.fill('NotForTheShell');
		await expect(input).toBeDisabled();
		await mobile.getByRole('button', { name: 'Close terminal search' }).tap();
		await expect(search).toBeHidden();

		// Both panes move from the dock into a sheet. Data can load even when
		// the teleported content has no usable height.
		const sheetSizes = [
			{ width: 320, height: 568 },
			{ width: 390, height: 780 },
		];
		await tools.getByRole('button', { name: 'Server status', exact: true }).tap();
		const status = mobile.getByRole('dialog', { name: /Server status/ });
		const metrics = status.locator('[data-status-metric]');
		await expect(metrics).toHaveCount(5, { timeout: 10_000 });
		for (const size of sheetSizes) {
			await mobile.setViewportSize(size);
			for (const metric of await metrics.all()) {
				await expect(metric).toBeVisible();
				await expect(metric).toBeInViewport({ ratio: 0.95 });
			}
		}
		await status.getByRole('button', { name: 'Close', exact: true }).first().tap();
		await expect(status).toHaveCount(0);
		assert.deepEqual(fileCalls, []);

		await fileButton.tap();
		const files = mobile.getByRole('dialog', { name: 'Files', exact: true });
		for (const size of sheetSizes) {
			await mobile.setViewportSize(size);
			const readme = files.getByText('readme.txt', { exact: true });
			await expect(readme).toBeVisible();
			await expect(readme).toBeInViewport({ ratio: 0.95 });
		}
		assert.ok(fileCalls.includes('directory'));
		const loads = fileCalls.filter((k) => k === 'directory').length;
		await files.getByRole('button', { name: 'Select files', exact: true }).tap();
		for (const name of ['目录', 'readme.txt']) await files.getByRole('button', { name, exact: true }).tap();
		const selected = files.locator('.workspace-file-selection');
		await expect(selected.getByRole('status')).toHaveText('2 selected');
		await selected.getByRole('button', { name: 'Delete', exact: true }).tap();
		const review = mobile.locator('.file-remove-review');
		await review.locator('summary').tap();
		await expect(review.locator('li')).toHaveCount(2);
		for (const name of ['/目录', '/readme.txt'])
			await expect(review.getByText(name, { exact: true })).toBeVisible();
		await mobile
			.getByRole('dialog')
			.filter({ has: review })
			.getByRole('button', { name: 'Cancel', exact: true })
			.tap();
		await expect(review).toHaveCount(0);
		await expect(selected.getByRole('status')).toHaveText('2 selected');
		await selected.getByRole('button', { name: 'Finish selecting files' }).tap();
		await expect(selected).toHaveCount(0);
		console.log('Mobile multi-select, delete review and cancellation verified');
		await files.getByRole('button', { name: 'Close', exact: true }).first().tap();
		await expect(files).toHaveCount(0);
		await fileButton.tap();
		await expect(files.getByText('readme.txt', { exact: true })).toBeVisible();
		await files.getByRole('button', { name: 'Close', exact: true }).first().tap();
		await title.getByRole('button', { name: 'Minimize', exact: true }).tap();
		await applicationButton(mobile, 'Remote Terminal').tap();
		await expect(output).toContainText('Touch123');
		assert.equal(fileCalls.filter((k) => k === 'directory').length, loads);
		assert.ok(!sent.join('').includes('NotForTheShell'));
		await tab.click({ button: 'right' });
		await mobile.getByText('Mark for suspend', { exact: true }).click();
		await tab.click({ button: 'right' });
		await expect(mobile.getByText('Unmark suspend', { exact: true })).toBeVisible();
		await mobile.keyboard.press('Escape');
		await title.getByRole('button', { name: 'Close tab Local Fixture', exact: true }).tap();
		await mobile.getByRole('button', { name: 'Resume · Local Fixture', exact: true }).tap();
		await expect(output).toContainText('Touch123');
		await screen.tap();
		await mobile.keyboard.type('Resumed');
		await expect(output).toContainText('Resumed');
		console.log('Mobile auxiliary key, input focus and suspend/resume with retained output verified');
		await mobile.close();
		console.log('Mobile dark mode, title controls, swipe, input, search, lazy SFTP and task restore verified');
	}

	// Delay the SSH banner on loopback. Filtering must not hide the only way
	// to cancel a connection or let a second connection start in parallel.
	async function pendingSearch() {
		const sockets = new Set();
		let attempts = 0;
		const slow = createTcpServer((socket) => {
			attempts++;
			sockets.add(socket);
			socket.on('error', () => socket.destroy());
			socket.on('close', () => sockets.delete(socket));
			socket.resume();
		});
		slow.listen(0, '127.0.0.1');
		await once(slow, 'listening');
		let compact;
		let saved;
		try {
			saved = await request(plugin('connections') + '/connections', {
				connection: {
					type: 'ssh',
					name: 'Waiting for SSH',
					host: fixture.host,
					port: slow.address().port,
					credentialId: credential.id,
					tags: ['Slow'],
				},
			});
			compact = await browser.newPage({
				baseURL: origin,
				locale: 'en-US',
				hasTouch: true,
				isMobile: true,
				viewport: { width: 390, height: 844 },
				storageState: await page.context().storageState(),
			});
			for (const view of [page, compact]) {
				const select = (element) => (view === compact ? element.tap() : element.click());

				for (const app of ['Remote Terminal', 'File Manager']) {
					await view.goto('/');
					await select(applicationButton(view, app));
					const search = view.locator('.connection-directory-search input');
					const target = view.getByRole('button', { name: /^Waiting for SSH ·/ });
					const cancel = view.getByRole('button', { name: /^Cancel · Waiting for SSH ·/ });
					const other = view.getByRole('button', { name: /^Local Fixture ·/ });
					const before = attempts;
					await select(target);
					await expect.poll(() => sockets.size).toBe(1);
					await expect(cancel).toBeVisible();
					await search.fill('Local Fixture');
					await expect(search).toBeFocused();
					await expect(other).toBeDisabled();
					await expect(cancel).toBeVisible();
					await select(cancel);
					await expect(other).toBeEnabled();
					await expect(search).toHaveValue('Local Fixture');
					await expect(cancel).toHaveCount(0);
					await expect(target).toHaveCount(0);
					await expect.poll(() => sockets.size).toBe(0);
					await view.getByRole('button', { name: 'Clear search', exact: true }).click();
					await expect(search).toBeFocused();
					await expect(search).toHaveValue('');
					await expect(target).toBeEnabled();
					await search.fill('no-such-connection');
					await expect(view.locator('[data-ui="empty-state"]')).toContainText('No matching connections');
					await select(view.getByRole('button', { name: 'Clear search', exact: true }));
					await expect(search).toBeFocused();
					await expect(target).toBeEnabled();
					assert.equal(attempts, before + 1);
				}
			}
		} finally {
			for (const socket of sockets) socket.destroy();
			slow.close();
			await compact?.close();
			if (saved) {
				const removed = await page.request.delete(plugin('connections') + '/connections/' + saved.id);
				assert.equal(removed.status(), 204);
			}
		}
		console.log('Pending SSH and SFTP cancellation remains available during desktop and mobile search');
	}

	async function concurrentResume() {
		const title = 'Local Fixture';
		const resumed = 'Resume · ' + title;
		const rival = await browser.newPage({
			baseURL: origin,
			locale: 'en-US',
			storageState: await page.context().storageState(),
		});

		const button = (view, name) => view.getByRole('button', { name, exact: true });

		const attempts = [];
		try {
			await open('Remote Terminal');
			await expect(page.locator('.xterm-rows')).toContainText('fixture$');
			await page.getByRole('tab', { name: title }).click({ button: 'right' });
			await page.getByText('Mark for suspend', { exact: true }).click();
			await expect
				.poll(async () =>
					(await request(plugin('workspace') + '/sessions')).items.some((item) => item.markedForSuspend),
				)
				.toBe(true);
			await button(page, 'Close tab ' + title).click();
			await expect(button(page, resumed)).toBeVisible();
			await rival.goto('/');
			await applicationButton(rival, 'Remote Terminal').click();
			// Both views start from the same suspended row. Hold only the second
			// handshake until the first window has been accepted by the real host.
			let held;
			await rival.routeWebSocket(/\/terminal\?sessionId=/, (socket) => {
				if (held) socket.connectToServer();
				else held = socket;
			});
			rival.on('request', (req) => {
				if (req.url().endsWith('/release')) attempts.push(req.url());
			});
			await button(rival, resumed).click();
			await expect.poll(() => !!held).toBe(true);
			await button(page, resumed).click();
			await expect(page.locator('.xterm-rows')).toContainText('fixture$');
			held.connectToServer();
			await expect(rival.locator('.workspace-reconnect-notice')).toBeVisible({ timeout: 10000 });
			await button(rival, 'Close tab ' + title).click();
			await expect(rival.getByRole('tab', { name: title })).toHaveCount(0);
			assert.deepEqual(attempts, []);
			await page.locator('.xterm-screen').click();
			await page.keyboard.type('StillAttached');
			await expect(page.locator('.xterm-rows')).toContainText('StillAttached');
			await page.getByRole('tab', { name: title }).click({ button: 'right' });
			await page.getByText('Unmark suspend', { exact: true }).click();
			await expect
				.poll(async () =>
					(await request(plugin('workspace') + '/sessions')).items.every((item) => !item.markedForSuspend),
				)
				.toBe(true);
			await button(page, 'Close tab ' + title).click();
			await expect.poll(async () => (await request(plugin('workspace') + '/sessions')).items).toEqual([]);
			const region = page.getByRole('region', { name: 'Remote Terminal', exact: true });
			await button(region, 'Close application').click();
			await expect(region).toHaveCount(0);
		} finally {
			await rival.close();
		}
		console.log('Closing a rejected concurrent resume leaves the actual terminal attached');
	}

	async function verifyQuickCredentials() {
		await page.goto('/');
		await applicationButton(page, 'Remote Terminal').click();
		await page.getByRole('button', { name: 'Add connection', exact: true }).click();
		const dialog = page.getByRole('dialog', { name: 'Add SSH connection' });

		const action = (name) => dialog.getByRole('button', { name, exact: true });

		const saved = dialog.getByRole('combobox', { name: 'Credential', exact: true });
		await dialog.getByRole('textbox', { name: 'Host', exact: true }).fill('fixture.test');
		await action('Use existing').click();
		await saved.click();
		await page.getByRole('option', { name: /Fixture/ }).click();
		await action('New credential').click();
		const user = dialog.getByRole('textbox', { name: 'Username', exact: true });
		await user.fill('inline-user');
		await dialog.getByLabel('Password', { exact: true }).fill(randomUUID());
		await action('Private key').click();
		const key = dialog.getByRole('textbox', { name: 'Private key', exact: true });
		await key.fill('draft-only');
		await action('Use existing').click();
		await expect(saved).toContainText('Fixture');
		await action('New credential').click();
		await expect(user).toHaveValue('inline-user');
		await expect(key).toHaveValue('draft-only');
		await action('Password').click();
		const savedConnection = page.waitForResponse(
			(r) => r.request().method() === 'POST' && r.url().endsWith('/connections'),
		);
		await action('Save').click();
		const response = await savedConnection;
		assert.ok(response.ok());
		const { connection, inlineCredential } = response.request().postDataJSON();
		assert.equal(connection.credentialId, null);
		assert.equal(inlineCredential.type, 'password');
		assert.equal(inlineCredential.username, 'inline-user');
		assert.ok(!('privateKey' in inlineCredential));
		await expect(dialog).toHaveCount(0);
		console.log('Quick SSH creation retains drafts and submits only the active credential');
	}

	await pendingSearch();

	await terminalInput();
	await editTerminalLayout();
	await terminalSessions();
	await concurrentResume();
	await fileEditing();
	await mobileTerminal();
	await verifyQuickCredentials();
	assert.deepEqual(errors, []);
} finally {
	peer?.kill();
	repository.close();
	await browser?.close();
	await host.close();
	await rm(directory, { recursive: true, force: true });
}
