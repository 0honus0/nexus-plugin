import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { GoHost } from '../../../../host/tests/fixtures/go-host.ts';
import { verifyCredentialGrid } from '../../credentials/tests/grid-browser.mjs';

// Run in a private loopback network with a local catalog and built CGO host.
const catalog = process.env.NEXUS_TEST_CATALOG;
assert.ok(catalog, 'Set NEXUS_TEST_CATALOG to a built local catalog');
const entries = JSON.parse(await readFile(catalog, 'utf8'));

const plugin = (name) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);

const cc = plugin('connections');
const creds = plugin('credentials') + '/credentials';
const root = await mkdtemp(join(tmpdir(), 'nexus-catalog-focus-'));
const fixture = { username: 'focus-fixture', password: randomUUID() };
const artifacts = new Map();
const repository = createServer((request, response) => {
	const content = artifacts.get(request.url);
	if (!content) response.writeHead(404).end();
	else response.end(content);
});

const button = (parent, name) => parent.getByRole('button', { name, exact: true });

const scenarios = [
	{
		app: 'Connections',
		root: '.connections-app',
		list: cc + '/catalog',
		retry: 'Reload',
		search: 'Search name, address or username',
		add: 'Add connection',
		edit: 'Edit connection',
		remove: 'Delete connection',
		clear: 'Clear search',
	},
	{
		app: 'Credentials',
		root: '.credentials-app',
		list: creds,
		retry: 'Retry',
		search: 'Search name or username',
		add: 'Add credential',
		edit: 'Edit credential',
		remove: 'Delete credential',
		clear: 'Reset filters',
	},
];

async function request(page, path, data) {
	const reply = await page.request.fetch(path, { method: data ? 'POST' : 'GET', data });
	assert.ok(reply.ok(), path + ' HTTP ' + reply.status());
	return reply.json();
}

async function open(page, scenario) {
	const tile = button(page, scenario.app);
	await expect(tile).toBeVisible();
	await expect(tile).not.toHaveAttribute('aria-busy', 'true');
	await tile.click();
	const app = page.locator(scenario.root);
	await expect(app).toBeVisible();
	return app;
}

async function fillSave(page, scenario, name, editing = false) {
	const dialog = page.getByRole('dialog', { name: editing ? scenario.edit : scenario.add, exact: true });
	await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
	if (!editing && scenario.app === 'Connections') {
		await button(dialog, 'Use existing').click();
		await dialog.getByRole('textbox', { name: 'Host', exact: true }).fill('127.0.0.1');
	} else if (!editing) {
		await dialog.getByRole('textbox', { name: 'Username', exact: true }).fill('fixture');
		await dialog.locator('input[autocomplete="new-password"]').fill(randomUUID());
	}
	if (scenario.app === 'Credentials') {
		const widths = await dialog
			.locator('[data-ui-part="dialog-footer"] button')
			.evaluateAll((buttons) => buttons.map((button) => button.offsetWidth));
		assert.equal(widths.length, 2);
		assert.ok(widths[0] > 0 && Math.abs(widths[0] - widths[1]) <= 1, 'credential actions share the footer equally');
	}
	await button(dialog, 'Save').press('Enter');
	await expect(dialog).toHaveCount(0);
}

async function editOperations(page, scenario) {
	const app = await open(page, scenario);
	const add = button(app, scenario.add);
	const search = app.getByLabel(scenario.search, { exact: true });
	const cards = app.locator('article');
	await add.press('Enter');
	await fillSave(page, scenario, 'Initial fixture');
	await expect(cards).toHaveCount(1);
	await expect(search).toBeFocused();

	await search.fill('Initial fixture');
	await cards.first().locator('[data-ui-part="card-main"]').press('Enter');
	await fillSave(page, scenario, 'Renamed fixture', true);
	await expect(cards).toHaveCount(0);
	await expect(search).toHaveValue('Initial fixture');
	await expect(search).toBeFocused();

	await button(app, scenario.clear).press('Enter');
	const remove = button(app, 'Delete · Renamed fixture');
	const confirm = page.getByRole('dialog', { name: scenario.remove, exact: true });
	await remove.press('Enter');
	await button(confirm, 'Cancel').press('Enter');
	await expect(remove).toBeFocused();
	await remove.press('Enter');
	await button(confirm, 'Delete').press('Enter');
	await expect(confirm).toHaveCount(0);
	await expect(cards).toHaveCount(0);
	await expect(add).toBeFocused();
}

async function batchOperations(page) {
	const app = await open(page, scenarios[0]);
	const pending = page.getByRole('dialog', { name: 'Import connections', exact: true });
	const batch = page.getByRole('dialog', { name: 'Batch actions', exact: true });
	await button(app, 'Import connections').click();
	const source = pending.getByRole('textbox', { name: 'Paste JSON' });
	await source.fill('[{}]');
	await button(pending, 'Preview').click();
	await expect(pending.getByRole('alert')).toContainText('item 1');
	assert.equal((await request(page, cc + '/catalog')).connections.length, 0);
	const profiles = [
		{ type: 'ssh', host: 'first.invalid', name: 'Batch A', port: 22, tags: ['Primary', 'Also'] },
		{ type: 'vnc', host: 'second.invalid', name: 'Batch B', port: 5900, tags: [] },
	];
	await pending.locator('input[type="file"]').setInputFiles({
		name: 'connections.json',
		mimeType: 'application/json',
		buffer: Buffer.from(JSON.stringify(profiles)),
	});
	await expect(source).toHaveValue(JSON.stringify(profiles));
	await button(pending, 'Preview').click();
	await expect(pending.getByText(/Create 2 new profiles/u)).toBeVisible();
	await button(pending, 'Import connections').click();
	await expect(pending).toHaveCount(0);
	await button(app, 'Batch actions').click();
	await expect(batch.getByRole('checkbox')).toHaveCount(2);
	await button(batch, 'Select all').click();
	await batch.getByRole('textbox', { name: 'Add tag' }).fill('Team');
	await button(batch, 'Preview').click();
	await button(batch, 'Save').click();
	await expect(batch).toHaveCount(0);
	const updated = (await request(page, cc + '/catalog')).connections;
	assert.equal(updated.length, 2);
	assert.ok(updated.every((item) => item.tags.includes('Team')));

	await button(app, 'Batch actions').click();
	await batch.getByRole('combobox').first().click();
	await page.getByRole('option', { name: 'Check profiles', exact: true }).click();
	await button(batch, 'Select all').click();
	await button(batch, 'Check profiles').click();
	await expect(batch.getByText('Review credentials or jump hosts')).toBeVisible();
	await expect(batch.getByText('Profile checks passed')).toBeVisible();
	await expect(batch.getByRole('button', { name: /^Test connection/u })).toHaveCount(0);
	await button(batch, 'Back').click();
	await batch.getByRole('combobox').first().click();
	await page.getByRole('option', { name: 'Export profiles', exact: true }).click();
	const download = page.waitForEvent('download');
	await button(batch, 'Export profiles').click();
	const file = await download;
	assert.equal(file.suggestedFilename(), 'connections.json');
	const exported = JSON.parse(await readFile(await file.path(), 'utf8'));
	assert.equal(exported.length, 2);
	for (const row of exported) assert.deepEqual(Object.keys(row).sort(), ['host', 'name', 'port', 'tags', 'type']);
	await expect(batch).toHaveCount(0);
}

async function retryCatalog(page, scenario, moveFocus) {
	const match = '**' + scenario.list;
	let fail = true;
	let gate;
	let entered = false;

	const intercept = async (route) => {
		if (route.request().method() !== 'GET') return route.continue();
		if (gate) {
			entered = true;
			await gate.promise;
		}
		if (fail) await route.fulfill({ status: 503, json: { code: 'SERVICE_UNAVAILABLE' } });
		else await route.continue();
	};

	await page.route(match, intercept);
	try {
		await page.reload();
		const app = await open(page, scenario);
		const retry = button(app, scenario.retry);
		const search = app.getByLabel(scenario.search, { exact: true });
		const add = button(app, scenario.add);
		await expect(retry).toBeVisible();
		await search.fill('Shared fixture');
		gate = Promise.withResolvers();
		await retry.press('Enter');
		await expect.poll(() => entered).toBe(true);
		if (moveFocus) await add.focus();
		fail = false;
		gate.resolve();
		await expect(app.locator('article').first()).toBeVisible();
		await expect(search).toHaveValue('Shared fixture');
		await expect(moveFocus ? add : search).toBeFocused();
		if (!moveFocus) {
			await page.keyboard.press('Tab');
			assert.equal(await app.evaluate((root) => root.contains(root.ownerDocument.activeElement)), true);
		}
	} finally {
		gate?.resolve();
		await page.unroute(match, intercept);
	}
}

async function groupedGrid(page) {
	const scenario = scenarios[0];
	const catalog = await request(page, scenario.list);
	const connections = Array.from({ length: 1000 }, (_, index) => ({
		...catalog.connections[0],
		id: randomUUID(),
		name: 'Server ' + String(index).padStart(4, '0'),
		tags: index === 0 ? ['Alpha', 'Beta'] : [index < 500 ? 'Alpha' : 'Beta'],
	}));
	const match = '**' + scenario.list;

	const intercept = (route) => route.fulfill({ json: { ...catalog, connections } });

	await page.route(match, intercept);
	try {
		await page.reload();
		const app = await open(page, scenario);
		const list = app.locator('.connections-list');
		const cards = list.locator('article');
		const search = app.getByLabel(scenario.search, { exact: true });
		const alpha = list.getByRole('button', { name: /^Alpha/u });
		const beta = list.getByRole('button', { name: /^Beta/u });
		const first = list.getByText('Server 0000', { exact: true });
		await expect(first).toBeInViewport();
		await expect(alpha).toContainText('500');
		assert.ok((await cards.count()) < 60);
		await alpha.press('Enter');
		await expect(alpha).toHaveAttribute('aria-expanded', 'false');
		await expect(alpha).toBeFocused();
		await expect(beta).toContainText('501');
		await expect(first).toBeInViewport();

		// A multi-tag record must render in both groups. Searching has its own collapse state.
		await search.fill('Server 0000');
		await expect(first).toHaveCount(2);
		await beta.click();
		await expect(first).toHaveCount(1);
		await search.fill('erver 0000');
		await expect(beta).toHaveAttribute('aria-expanded', 'true');
		await search.fill('');
		await expect(alpha).toHaveAttribute('aria-expanded', 'false');
		await expect(beta).toHaveAttribute('aria-expanded', 'true');
		await alpha.click();
		await search.focus();
		await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
		await expect(list.getByText('Server 0999', { exact: true })).toBeInViewport();
		await expect(first).toHaveCount(0);
		assert.ok((await cards.count()) < 60);
		await search.fill('Server 0256');
		await expect(cards).toHaveCount(1);
		await expect(list.getByText('Server 0256', { exact: true })).toBeInViewport();
	} finally {
		await page.unroute(match, intercept);
	}
}

async function credentialLabels(page) {
	const name = 'Shared fixture';
	const privateKey = 'opaque key material';
	for (const [username, type] of [
		['alpha', 'password'],
		['beta', 'password'],
		['alpha', 'privateKey'],
		['alpha', 'password'],
	]) {
		await request(page, creds, {
			credential: {
				name,
				username,
				type,
				...(type === 'password' ? { password: randomUUID() } : { privateKey, passphrase: '' }),
			},
		});
	}
	await page.reload();
	const app = await open(page, scenarios[1]);
	const cards = app.locator('article').filter({ hasText: name });
	await expect(cards).toHaveCount(4);
	for (const action of ['Edit', 'Delete']) {
		const labels = await cards
			.locator(`button[aria-label^="${action} ·"]`)
			.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')));
		assert.equal(labels.length, 4);
		assert.equal(new Set(labels).size, 4);
	}
	const beta = cards.filter({ hasText: 'beta' }).locator('button[aria-label^="Delete ·"]');
	const label = await beta.getAttribute('aria-label');
	await app.getByLabel(scenarios[1].search, { exact: true }).fill('beta');
	await expect(app.locator('article')).toHaveCount(1);
	const remove = button(app, label);
	await remove.press('Enter');
	const dialog = page.getByRole('dialog', { name: 'Delete credential' });
	await expect(dialog).toHaveAccessibleDescription(/Unlink.*Shared fixture.*beta/u);
	await button(dialog, 'Cancel').press('Enter');
	await expect(remove).toBeFocused();
	assert.equal((await request(page, creds)).items.length, 4);
}

let browser;
try {
	repository.listen(0, '127.0.0.1');
	await once(repository, 'listening');
	const repo = 'http://127.0.0.1:' + repository.address().port;
	for (const { versions } of entries) {
		for (const { distributions } of versions) {
			for (const item of distributions) {
				const file = basename(new URL(item.tarball).pathname);
				artifacts.set('/' + file, await readFile(join(dirname(catalog), file)));
				item.tarball = repo + '/' + file;
			}
		}
	}
	artifacts.set('/catalog.json', JSON.stringify(entries));
	browser = await chromium.launch();
	for (const width of [320, 1440]) {
		const host = new GoHost(join(root, String(width)));
		const origin = await host.start();
		const context = await browser.newContext({
			baseURL: origin,
			locale: 'en-US',
			viewport: { width, height: width === 320 ? 568 : 900 },
			hasTouch: width === 320,
			reducedMotion: 'reduce',
		});
		try {
			await context.route('**/*', (route) =>
				new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
			);
			const page = await context.newPage();
			page.setDefaultTimeout(8000);
			await request(page, '/api/auth/initialize', fixture);
			const market = plugin('marketplace');
			const source = await request(page, market + '/repositories', { url: repo + '/catalog.json' });
			const pack = entries.find(({ id }) => id === '@nexus-terminal/connections');
			const plan = await request(page, market + '/manager/install-plan', {
				kind: 'repository',
				repositoryId: source.id,
				pluginId: pack.id,
				version: pack.versions[0].package.version,
			});
			assert.deepEqual(plan.blockers, []);
			assert.ok(!JSON.stringify(plan).includes('@nexus-terminal/ssh-tools'));
			const install = await request(page, market + '/manager/install', {
				target: plan.target,
				revision: plan.revision,
			});
			await expect
				.poll(async () => (await request(page, market + '/manager/operations/' + install.id)).state)
				.toBe('succeeded');
			await page.goto('/');
			for (const scenario of scenarios) {
				await editOperations(page, scenario);
				await page.reload();
			}
			await batchOperations(page);
			await credentialLabels(page);
			await request(page, cc + '/connections', {
				connection: { type: 'ssh', name: 'Shared fixture', host: '127.0.0.1', port: 22 },
			});
			for (const scenario of scenarios) {
				await retryCatalog(page, scenario, false);
				await retryCatalog(page, scenario, true);
			}
			await verifyCredentialGrid(page, width === 320);
			await groupedGrid(page);
			console.log(`Catalog keyboard restoration, accessible labels and batch operations verified at ${width}px`);
		} finally {
			await context.close();
			await host.close();
		}
	}
} finally {
	await browser?.close();
	repository.close();
	await rm(root, { recursive: true, force: true });
}
