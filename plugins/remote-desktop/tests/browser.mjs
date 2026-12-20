import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as tcp } from 'node:net';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { createSecureContext, TLSSocket } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { applicationButton, expectWindowBackground } from '../../../scripts/browser-fixtures.mjs';
import { VncFixture } from './vnc-fixture.mjs';
import manifest from '../package.json' with { type: 'json' };

// Use only the freshly packaged catalog and local protocol fixtures. No external desktops.
const fullSession = process.env.NEXUS_TEST_RDP_XVFB === '1';
const catalogFile = process.env.NEXUS_TEST_CATALOG;
assert.ok(catalogFile, 'Set NEXUS_TEST_CATALOG to the local catalog.json produced by package-all.sh');
const host = resolve(import.meta.dirname, '../../../../host');
const entries = JSON.parse(readFileSync(catalogFile)).filter((e) =>
	['connections', 'credentials', 'document', 'desktop-tools', 'remote-desktop', 'ui', 'utils'].includes(
		e.id.split('/').pop(),
	),
);
const blobs = {};
const server = createServer((req, res) => {
	if (!Object.hasOwn(blobs, req.url)) {
		res.writeHead(404).end();
		return;
	}
	res.setHeader('content-type', req.url.endsWith('.json') ? 'application/json' : 'application/octet-stream');
	res.end(blobs[req.url]);
});
const fixture = new VncFixture();
const vnc = fixture.server;
const guacdPort = process.env.NEXUS_TEST_GUACD_PORT;

async function verifyInput(page, target, mode, socket) {
	assert.ok(socket && !socket.isClosed());
	const bounds = await target.boundingBox();
	await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
	await page.keyboard.press('ArrowRight');
	await expect
		.poll(() => fixture.events.filter(([kind]) => kind === 'key'))
		.toEqual([
			['key', 1, 0xff53],
			['key', 0, 0xff53],
		]);
	const pointer = fixture.events.filter(([kind]) => kind === 'pointer');
	const press = pointer.findIndex(([, buttons]) => buttons === 1);
	assert.ok(press >= 0 && pointer.slice(press + 1).some(([, buttons]) => buttons === 0));
	assert.ok(Math.abs(pointer[press][2] - 32) <= 1 && Math.abs(pointer[press][3] - 24) <= 1);
	const handle = page.locator('.remote-desktop-toolbar-handle');
	if (await handle.count()) await handle.hover();
	await page.getByRole('button', { name: 'Text clipboard', exact: true }).click();
	const clipboard = page.getByRole('dialog', { name: 'Text clipboard' });
	await clipboard.getByRole('textbox', { name: 'Local text' }).fill('local fixture');
	await clipboard.getByRole('button', { name: 'Send to remote clipboard' }).click();
	await expect.poll(() => fixture.events).toContainEqual(['text', 'local fixture']);
	fixture.clipboard('remote fixture');
	await expect(clipboard.getByRole('textbox', { name: 'Text from remote' })).toHaveValue('remote fixture');
	await clipboard.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(clipboard).toHaveCount(0);
	if (await handle.count()) await handle.hover();
	await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
	await expect(target).toHaveCount(0);
	await expect.poll(() => socket.isClosed()).toBe(true);
	// A detached guacd worker may wait for its own idle timeout before
	// closing the VNC socket. The browser WebSocket must already be closed.
	await expect.poll(() => fixture.client.destroyed, { timeout: mode === 'guacd' ? 25000 : 5000 }).toBe(true);
	console.log(mode + ' mouse, keyboard and bidirectional text clipboard verified');
}

const gateway = tcp((socket) => {
	socket.on('error', () => {});
	let data = '',
		state = 0;
	socket.on('data', (chunk) => {
		if (state === 2) return;
		data += chunk.toString();
		if (!state && data.includes('6.select,3.vnc;')) {
			state++;
			socket.write('4.args,13.VERSION_1_1_0,8.hostname,4.port,8.password;');
		}
		if (state === 1 && data.includes('7.connect,')) {
			state++;
			socket.write('5.ready,7.fixture;4.size,1.0,2.64,2.48;4.name,2.测试;4.sync,1.1;');
		}
	});
});
const root = mkdtempSync(join(tmpdir(), 'nexus-desktop-'));
const all = [vnc, server, gateway];
let browser, proc;
try {
	const executable = process.env.NEXUS_TEST_HOST || join(root, 'nexus');
	if (!process.env.NEXUS_TEST_HOST) execFileSync('go', ['build', '-o', executable, './cmd/nexus'], { cwd: host });
	const cert = join(root, 'cert.pem'),
		key = join(root, 'key.pem');
	execFileSync(
		'openssl',
		[
			'req',
			'-x509',
			'-newkey',
			'rsa:2048',
			'-nodes',
			'-subj',
			'/CN=localhost',
			'-days',
			'1',
			'-keyout',
			key,
			'-out',
			cert,
		],
		{ stdio: 'ignore' },
	);
	const secureContext = createSecureContext({ key: readFileSync(key), cert: readFileSync(cert) });
	const rdpData = Promise.withResolvers();
	let probes = 0;
	// Stop at the first CredSSP message following the certificate check.
	const rdp = tcp((socket) => {
		socket.on('error', () => {});
		let packet = Buffer.alloc(0);

		function negotiate(chunk) {
			packet = Buffer.concat([packet, chunk]);
			if (packet.length < 4 || packet.length < packet.readUInt16BE(2)) return;
			socket.off('data', negotiate);
			probes++;
			if (packet[5] !== 0xe0) return socket.destroy();
			socket.write(Buffer.from([3, 0, 0, 19, 14, 0xd0, 0, 0, 0, 0, 0, 2, 0, 8, 0, 2, 0, 0, 0]));
			const secure = new TLSSocket(socket, { isServer: true, secureContext });
			secure.on('error', () => {});
			secure.once('data', (first) => rdpData.resolve(first[0]));
		}

		socket.on('data', negotiate);
	});
	all.push(rdp);
	for (const s of all) {
		s.listen(0, '127.0.0.1');
		await once(s, 'listening');
	}
	const repo = 'http://127.0.0.1:' + server.address().port;
	for (const entry of entries) {
		const dist = entry.versions[0].distributions[0],
			path = '/' + basename(dist.tarball);
		blobs[path] = readFileSync(join(dirname(catalogFile), path));
		dist.tarball = repo + path;
	}
	blobs['/catalog.json'] = JSON.stringify(entries);
	proc = spawn(executable, [], {
		cwd: host,
		env: {
			...process.env,
			HOST: '127.0.0.1',
			PORT: '0',
			PUBLIC_ORIGIN: '',
			DATA_DIRECTORY: root,
			NEXUS_GUACD_HOST: '127.0.0.1',
			NEXUS_GUACD_PORT: guacdPort || String(gateway.address().port),
		},
	});
	proc.stderr.resume();

	const origin = await new Promise((resolve, reject) => {
		proc.on('exit', () => reject(new Error('Host exited before listening')));
		proc.on('error', reject);
		createInterface({ input: proc.stdout }).on('line', (line) => {
			const record = JSON.parse(line);
			if (record.msg === 'HTTP_LISTENING') resolve(record.origin);
		});
	});
	browser = await chromium.launch();
	const page = await browser.newPage({ baseURL: origin, locale: 'en-US', viewport: { width: 1440, height: 900 } });
	page.setDefaultTimeout(12000);
	let desktopSocket;
	page.on('websocket', (socket) => {
		if (new URL(socket.url()).pathname.endsWith('/desktop')) desktopSocket = socket;
	});

	const plugin = (name) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);

	async function request(path, body) {
		const res = await page.request.fetch(path, { method: body ? 'POST' : 'GET', data: body });
		if (!res.ok()) throw Error(path + ' HTTP ' + res.status());
		if (res.status() !== 204) return res.json();
	}

	await request('/api/auth/initialize', { username: 'fixture', password: 'isolated-fixture-only' });
	const m = plugin('marketplace');
	const { id: repositoryId } = await request(m + '/repositories', { url: repo + '/catalog.json' });
	const plan = await request(m + '/manager/install-plan', {
		kind: 'repository',
		repositoryId,
		pluginId: manifest.name,
		version: manifest.version,
	});
	assert.deepEqual(plan.blockers, []);
	const op = await request(m + '/manager/install', { target: plan.target, revision: plan.revision });
	for (let i = 0; i < 120; i++) {
		const record = await request(m + '/manager/operations/' + op.id);
		if (record.state === 'succeeded') break;
		if (i === 119) throw Error('Installation timed out');
		if (record.state === 'failed') throw Error('Installation failed: ' + record.error);
		await delay(100);
	}
	await page.goto('/');
	await applicationButton(page, 'Remote Desktop').click();
	const empty = page.locator('.remote-desktop-setup [data-ui="empty-state"]');
	for (const [width, height] of [
		[1440, 900],
		[390, 844],
		[320, 568],
	]) {
		await page.setViewportSize({ width, height });
		await expect(empty).toBeVisible();
		await expectWindowBackground(empty);
		await expect
			.poll(() =>
				empty.evaluate((element) => {
					const frame = element.closest('.remote-desktop-setup-frame');
					const top = frame.querySelector('.remote-desktop-setup__toolbar').getBoundingClientRect().bottom;
					const bottom = frame.getBoundingClientRect().bottom;
					const icon = element.querySelector('[data-ui-part="empty-state-icon"]').getBoundingClientRect();
					const button = element.querySelector('button').getBoundingClientRect();
					return Math.abs((icon.top + button.bottom - top - bottom) / 2 + 16);
				}),
			)
			.toBeLessThan(2);
	}
	await page.setViewportSize({ width: 1440, height: 900 });
	await request(plugin('connections') + '/connections', {
		connection: { type: 'vnc', name: 'Local Fixture', host: '127.0.0.1', port: vnc.address().port },
	});
	const login = await request(plugin('credentials') + '/credentials', {
		credential: { type: 'password', name: 'fixture', username: 'local', password: 'isolated-only' },
	});
	await request(plugin('connections') + '/connections', {
		connection: {
			type: 'rdp',
			name: 'Local RDP',
			host: '127.0.0.1',
			port: fullSession ? 33389 : rdp.address().port,
			credentialId: login.id,
		},
	});
	await request(plugin('connections') + '/connections', {
		connection: {
			type: 'rdp',
			name: 'Missing login',
			host: '127.0.0.1',
			port: rdp.address().port,
			credentialId: null,
		},
	});
	assert.deepEqual(await request(plugin('desktop-tools') + '/modes'), { guacamole: true });
	// Hold only this fixture connection so the pending action can be measured and cancelled deterministically.
	const mobile = await browser.newPage({
		baseURL: origin,
		locale: 'en-US',
		isMobile: true,
		hasTouch: true,
		viewport: { width: 390, height: 844 },
		storageState: await page.context().storageState(),
	});
	const allowResponse = Promise.withResolvers();
	await mobile.route(
		'**/sessions',
		async (route) => {
			await allowResponse.promise;
			await route.fulfill({ status: 503 });
		},
		{ times: 1 },
	);
	try {
		await mobile.goto('/');
		await applicationButton(mobile, 'Remote Desktop').tap();
		const target = mobile.locator('[data-protocol=vnc]').first();
		await target.tap();
		await expect(target).toHaveAttribute('aria-busy', 'true');
		await expect(target).toContainText('Cancel');
		for (const width of [390, 320]) {
			await mobile.setViewportSize({ width, height: 740 });
			const gaps = await target.evaluate((card) => {
				const action = card.querySelector('.remote-desktop-target__action');
				const contents = document.createRange();
				contents.selectNodeContents(action);
				const label = contents.getBoundingClientRect();
				const bounds = card.getBoundingClientRect();
				const body = card.querySelector('.remote-desktop-target__body').getBoundingClientRect();
				return [
					label.left - body.right,
					bounds.right - label.right,
					label.top - bounds.top,
					bounds.bottom - label.bottom,
				];
			});
			assert.ok(Math.min(...gaps) >= 0, `Cancel overflows at ${width}px: ${gaps}`);
		}
		await target.tap();
		await expect(target).not.toHaveAttribute('aria-busy', 'true');
	} finally {
		allowResponse.resolve();
		await mobile.close();
	}
	await page.goto('/');
	await applicationButton(page, 'Remote Desktop').click();
	const search = page.getByRole('searchbox');
	await search.fill('no-such-desktop');
	await empty.getByRole('button', { name: 'Clear search' }).click();
	await expect(search).toHaveValue('');
	await expect(search).toBeFocused();
	await page.getByRole('button', { name: 'Native', exact: true }).click();
	await page.locator('[data-protocol=vnc]').first().click();
	await page.waitForFunction(() =>
		Array.from(document.querySelectorAll('canvas')).some(
			(c) => c.width === 64 && c.height === 48 && c.getContext('2d')?.getImageData(0, 0, 1, 1).data[0] === 0x34,
		),
	);
	console.log('Native noVNC framebuffer verified');
	await verifyInput(page, page.locator('.remote-desktop-screen canvas').first(), 'noVNC', desktopSocket);
	await page.reload();
	await applicationButton(page, 'Remote Desktop').click();
	await page.getByRole('button', { name: 'Guacd', exact: true }).click();
	await page.locator('[data-protocol=vnc]').first().click();
	await page.waitForFunction(
		() =>
			!document.querySelector('.remote-desktop-setup') &&
			document.querySelector('.remote-desktop-guacamole canvas'),
	);
	console.log('browser Guacamole connected');
	if (guacdPort) await verifyInput(page, page.locator('.remote-desktop-guacamole'), 'guacd', desktopSocket);
	await page.reload();
	await applicationButton(page, 'Remote Desktop').click();
	await page.getByRole('button', { name: 'Native', exact: true }).click();
	await page.setViewportSize({ width: 320, height: 740 });
	const missing = page.locator('[data-protocol=rdp]').filter({ hasText: 'Missing login' });
	await missing.click();
	const edit = page.getByRole('dialog', { name: 'Edit connection' });
	await expect(edit).toBeVisible();
	// A modal can temporarily hide the underlying window from the accessibility tree.
	await expect(page.getByRole('region', { name: 'Remote Desktop', exact: true, includeHidden: true })).toBeVisible();
	// The remote desktop picker itself is a Connections region. No separate catalog should open.
	const regions = page.getByRole('region', { name: 'Connections', exact: true, includeHidden: true });
	await expect(regions).toHaveCount(1);
	await expect(regions.filter({ has: missing })).toHaveCount(1);
	await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(edit).toHaveCount(0);
	await expect(missing).toBeVisible();

	const requested = () =>
		page.waitForRequest((req) =>
			decodeURIComponent(new URL(req.url()).pathname).endsWith('/desktop-tools/sessions'),
		);

	const firstRequest = requested();
	await page.locator('[data-protocol=rdp]').filter({ hasText: 'Local RDP' }).click();
	const compact = (await firstRequest).postDataJSON().display;
	assert.equal(compact.width, 320);
	assert.equal(compact.dpi, 96);
	const trust = page.getByRole('button', { name: 'Trust once', exact: true });
	await expect(trust).toBeVisible();
	const certificate = page.getByRole('dialog').filter({ has: trust });
	await expect.poll(() => certificate.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
	await expect(trust).toBeInViewport();
	console.log('Compact credential repair cancellation and certificate actions verified');
	await page.setViewportSize({ width: 1440, height: 900 });
	const confirmed = requested();
	await page.getByRole('button', { name: 'Trust once' }).click();
	const expanded = (await confirmed).postDataJSON().display;
	assert.ok(expanded.width > compact.width);
	assert.equal(expanded.dpi, 96);
	console.log('RDP follows the window size across certificate review');
	if (fullSession) {
		const screen = page.locator('.remote-desktop-viewport:not([data-setup]) canvas').first();
		await screen.waitFor({ state: 'visible' });

		async function checkColor(channel) {
			await page.waitForFunction((channel) => {
				const canvas = document.querySelector('.remote-desktop-viewport:not([data-setup]) canvas');
				if (!canvas || canvas.width < 320 || canvas.height < 240) return false;
				const pixel = canvas.getContext('2d').getImageData(70, 70, 1, 1).data;
				return (
					pixel[channel] > 140 &&
					pixel[channel] > pixel[(channel + 1) % 3] + 40 &&
					pixel[channel] > pixel[(channel + 2) % 3] + 40
				);
			}, channel);
		}

		await checkColor(2);
		await screen.click();
		await checkColor(1);
		await page.keyboard.press('ArrowRight');
		await checkColor(0);
		const handle = page.locator('.remote-desktop-toolbar-handle');
		if (await handle.count()) await handle.hover();
		await page.locator('.remote-desktop-disconnect').click();
		await screen.waitFor({ state: 'detached' });
		console.log('IronRDP NLA session, framebuffer, mouse, keyboard and disconnect verified');
	} else {
		assert.equal(await Promise.race([rdpData.promise, delay(8000, -1, { ref: false })]), 0x30);
		assert.equal(probes, 3);
		console.log('IronRDP certificate prompt, TLS and clean path verified');
	}
	// An update from a second window is for the next connection, not the current remote desktop.
	for (const [mode, engine] of [
		['Native', 'noVNC'],
		['Guacd', 'Guacd'],
	]) {
		const original = { type: 'vnc', name: mode + ' original', host: '127.0.0.1', port: vnc.address().port };
		const changed = {
			...original,
			type: 'rdp',
			name: mode + ' edited',
			port: rdp.address().port,
			credentialId: login.id,
		};
		const path = plugin('connections') + '/connections';
		const saved = await request(path, { connection: original });
		await page.reload();
		await applicationButton(page, 'Remote Desktop').click();
		await page.getByRole('button', { name: mode, exact: true }).click();
		const selected = page.waitForRequest((req) =>
			decodeURIComponent(new URL(req.url()).pathname).endsWith('/desktop-tools/sessions'),
		);
		await page.locator('[data-protocol=vnc]').filter({ hasText: original.name }).click();
		assert.equal((await selected).postDataJSON().expectedUpdatedAt, saved.updatedAt);
		const session = page.locator('.remote-desktop-session');
		await expect(session).toContainText(original.name);
		const before = probes;
		const refreshed = page.waitForResponse(async (response) => {
			if (!decodeURIComponent(new URL(response.url()).pathname).endsWith('/connections/catalog')) return false;
			const { connections } = await response.json();
			return connections.some((item) => item.id === saved.id && item.name === changed.name);
		});
		const edit = await page.request.put(path + '/' + saved.id, {
			data: { connection: changed, expectedUpdatedAt: saved.updatedAt },
		});
		assert.equal(edit.status(), 200);
		await refreshed;
		await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
		await expect(session).toContainText(original.name);
		await expect(session.locator('span')).toContainText(/\bVNC\b/);
		await expect(session.locator('span')).toContainText(engine);
		assert.equal(probes, before);

		const handle = page.locator('.remote-desktop-toolbar-handle');
		if (await handle.count()) await handle.hover();
		await page.locator('.remote-desktop-disconnect').click();
		await page.getByRole('button', { name: 'Native', exact: true }).click();
		await page.locator('[data-protocol=rdp]').filter({ hasText: changed.name }).click();
		await expect(page.getByRole('button', { name: 'Trust once', exact: true })).toBeVisible();
		assert.equal(probes, before + 1);

		// An open certificate prompt belongs to this revision only.
		const revised = await edit.json();
		const replace = await page.request.put(path + '/' + saved.id, {
			data: { connection: original, expectedUpdatedAt: revised.updatedAt },
		});
		assert.equal(replace.status(), 200);
		await expect(page.getByRole('button', { name: 'Trust once', exact: true })).toHaveCount(0);
		await expect(page.locator('[data-protocol=vnc]').filter({ hasText: original.name })).toBeEnabled();
		console.log(engine + ' keeps the active VNC identity until the edited RDP profile is explicitly reopened');
	}
} finally {
	await browser?.close();
	if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
		const exited = once(proc, 'exit');
		const deadline = setTimeout(() => proc.kill('SIGKILL'), 5000);
		proc.kill('SIGTERM');
		try {
			await exited;
		} finally {
			clearTimeout(deadline);
		}
	}
	for (const s of all) s.close();
	rmSync(root, { recursive: true, force: true });
}
