import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium, expect } from '@playwright/test';
import { GoHost } from '../../../../host/tests/fixtures/go-host.ts';

const catalog = process.env.NEXUS_TEST_CATALOG;
assert.ok(catalog, 'Set NEXUS_TEST_CATALOG to the built local catalog.json');
const entries = JSON.parse(await readFile(catalog, 'utf8'));
const workspace = entries.find(({ id }) => id === '@nexus-terminal/workspace');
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
		cwd: new URL('../../../../host/cmd/nexus/testdata/ssh/', import.meta.url),
	});
	peer = spawn(binary, [], { stdio: ['ignore', 'pipe', 'inherit'] });
	const lines = createInterface({ input: peer.stdout });
	const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(10_000) });
	lines.close();
	const fixture = JSON.parse(line);
	const origin = await host.start();
	browser = await chromium.launch();
	const page = await browser.newPage({ baseURL: origin, locale: 'en-US', viewport: { width: 1440, height: 900 } });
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
	const plan = await request(market + '/manager/install-plan', {
		kind: 'repository',
		repositoryId: source.id,
		pluginId: workspace.id,
		version: workspace.versions[0].package.version,
	});
	assert.deepEqual(plan.blockers, []);
	const operation = await request(market + '/manager/install', { plan });
	await expect
		.poll(
			async () => {
				const record = await request(market + '/manager/operations/' + operation.id);
				return record.state;
			},
			{ timeout: 60_000 },
		)
		.toBe('succeeded');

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

	async function open(title) {
		await page.goto('/');
		await page.locator('.desktop-cover:not([aria-busy="true"])').filter({ hasText: title }).first().click();
		await page.getByText('Local Fixture', { exact: true }).first().click();
	}

	await open('Remote Terminal');
	await expect(page.locator('.fingerprint-rows code')).toHaveAttribute('aria-label', fixture.fingerprint);
	await page.getByRole('button', { name: 'Trust and connect' }).click();
	await expect(page.locator('.xterm-rows')).toContainText('fixture$');
	await page.locator('.xterm-screen').click();
	await page.keyboard.type('EchoTest123');
	await expect(page.locator('.xterm-rows')).toContainText('EchoTest123');
	console.log('Terminal output and input echo verified');

	const editor = page.locator('.monaco-editor .view-lines');

	async function openFile(text) {
		await open('File Manager');
		await page.getByText('readme.txt', { exact: true }).first().dblclick();
		await expect(editor).toContainText(text, { timeout: 15_000 });
	}

	await openFile('Nexus');
	await editor.click();
	await page.keyboard.press('Control+a');
	await page.keyboard.type('Nexus Playground');
	const saved = page.waitForResponse(
		(response) => response.request().method() !== 'GET' && new URL(response.url()).pathname.endsWith('/file'),
	);
	await page.keyboard.press('Control+s');
	assert.equal((await saved).status(), 204);
	await openFile('Nexus Playground');
	assert.deepEqual(errors, []);
	console.log('SFTP list, preview, edit, save and reopen verified');
} finally {
	peer?.kill();
	repository.close();
	await browser?.close();
	await host.close();
	await rm(directory, { recursive: true, force: true });
}
