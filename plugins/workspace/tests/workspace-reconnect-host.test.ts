import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createConnection, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { expect as browserExpect } from '@playwright/test';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { startBrowser } from '../../test/tests/browser-session';
import { pluginFixture, startHost, until } from '../../test/tests/host';
import { startWorkspaceSsh } from './fixtures/workspace-ssh';
import { SessionListResponseSchema } from '../src/shared/workspace-types';

const id = '@nexus-terminal/workspace';

const resource = (name: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);

async function startSshProxy(resources: AsyncDisposableStack, sshPort: number) {
	// The configured target only resolves inside this fixture's routing rule.
	const targetHost = 'workspace-recovery.invalid';
	const authority = targetHost + ':' + sshPort;
	const tunnels: string[] = [];
	const sockets = new Set<Duplex>();
	const server = createServer();
	server.on('connect', (request, local, head) => {
		if (request.url !== authority) {
			local.end('HTTP/1.1 403 Forbidden\r\n\r\n');
			return;
		}
		const remote = createConnection({ host: '127.0.0.1', port: sshPort });
		sockets.add(remote);
		remote.on('error', () => local.destroy());
		local.on('error', () => remote.destroy());
		local.once('close', () => remote.destroy());
		remote.once('close', () => {
			sockets.delete(remote);
			local.destroy();
		});
		remote.once('connect', () => {
			tunnels.push(authority);
			local.write('HTTP/1.1 200 Connection Established\r\n\r\n');
			if (head.length) remote.write(head);
			local.pipe(remote).pipe(local);
		});
	});
	server.on('connection', (socket: Socket) => {
		sockets.add(socket);
		socket.once('close', () => sockets.delete(socket));
	});
	server.listen(0, '0.0.0.0');
	await once(server, 'listening');
	resources.defer(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return { targetHost, authority, tunnels, port: (server.address() as AddressInfo).port };
}

it('reconnects routed SSH in place, preserves scrollback and supports cancellation across widths', async () => {
	await using resources = new AsyncDisposableStack();
	const host = await startHost(
		resources,
		id,
		['ssh', 'credentials', 'connections', 'remote-tools', 'file-manager', 'workspace'].map((name) =>
			pluginFixture(new URL('../../' + name + '/', import.meta.url), '@nexus-terminal/' + name),
		),
	);
	const directory = await mkdtemp(join(tmpdir(), 'nexus-reconnect-'));
	resources.defer(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, 'retained.txt'), 'SSH generation fixture');

	let authenticate = () => true as boolean | Promise<boolean>;

	const ssh = await startWorkspaceSsh(resources, directory, { acceptAuthentication: () => authenticate() });
	const proxy = await startSshProxy(resources, ssh.port);
	const credential = z.object({ id: z.uuid() }).parse(
		await host.json(
			resource('credentials') + '/credentials',
			{
				credential: { name: 'SSH fixture', username: 'fixture', password: 'fixture-only', type: 'password' },
			},
			'POST',
			201,
		),
	);
	await host.json(
		resource('connections') + '/connections',
		{
			connection: {
				name: 'Recoverable SSH',
				host: proxy.targetHost,
				port: ssh.port,
				type: 'ssh',
				credentialId: credential.id,
				tags: [],
				route: {
					kind: 'proxy',
					protocol: 'http-connect',
					host: 'sdk-repository.test',
					port: proxy.port,
					credentialId: null,
				},
			},
		},
		'POST',
		201,
	);
	const { page, origin } = await startBrowser(resources, host.origin, {
		viewport: { width: 1280, height: 800 },
		locale: 'en-US',
		reducedMotion: 'reduce',
	});
	page.setDefaultTimeout(8000);
	const pageErrors: string[] = [];
	page.on('pageerror', (error) => pageErrors.push(error.message));
	const output = process.env.NEXUS_WORKSPACE_RECONNECT_SCREENSHOTS;
	if (output) await mkdir(output, { recursive: true });

	await page.goto(origin);
	await page.getByLabel('Username', { exact: true }).fill('owner');
	await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await page
		.locator('[data-tile="@nexus-terminal/workspace:applications:main"]')
		.getByRole('button', { name: 'Remote Terminal', exact: true })
		.click();
	const workspace = page.getByRole('region', { name: 'Remote Terminal', exact: true }).first();
	await workspace.getByRole('button', { name: 'Recoverable SSH', exact: true }).click();
	await page.getByRole('button', { name: 'Trust and connect', exact: true }).click();
	const tab = workspace.getByRole('tab', { name: 'Recoverable SSH', exact: true });
	const terminal = workspace.locator('.workspace-terminal');
	const rows = terminal.locator('.xterm-rows');
	const notice = workspace.locator('.workspace-reconnect-notice');
	const reconnect = notice.getByRole('button', { name: 'Reconnect', exact: true });
	const cancel = notice.getByRole('button', { name: 'Cancel', exact: true });
	const keyboard = workspace.getByRole('toolbar', { name: 'Keyboard', exact: true });
	const compactKeyboard = workspace.getByRole('button', { name: 'Keyboard', exact: true });
	await browserExpect(tab).toHaveAttribute('aria-description', 'Connected');
	await browserExpect(workspace.locator('.workspace-surface')).toHaveAttribute('data-profile', 'wide');
	await browserExpect(workspace.getByRole('button', { name: 'Show keyboard', exact: true })).toHaveCount(0);

	const list = async () =>
		SessionListResponseSchema.parse(await host.json(resource('workspace') + '/sessions')).items;

	const [session] = await list();
	const retainedFile = workspace.getByRole('button', { name: 'retained.txt', exact: true });
	await browserExpect(retainedFile).toBeVisible();
	expect(ssh.channels).toHaveLength(1);
	expect(proxy.tunnels).toEqual([proxy.authority, proxy.authority, proxy.authority]);

	function disconnectTerminal() {
		const peer = ssh.shellPeers.get(ssh.channels.at(-1)!);
		expect(peer).toBeDefined();
		peer!.end();
	}

	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 800 });
		await browserExpect(workspace.locator('.workspace-surface')).toHaveAttribute(
			'data-profile',
			width < 700 ? 'compact' : 'wide',
		);
		await browserExpect(
			terminal.locator('.xterm-screen'),
			`SSH terminal stays in view at ${width}px`,
		).toBeInViewport();
		const previousSize = await rows.evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
		const compact = width < 700;
		await terminal.dispatchEvent('wheel', { ctrlKey: true, deltaY: compact ? -90 : 90 });
		const fontSize = `${previousSize + (compact ? 1 : -1)}px`;
		await browserExpect(rows).toHaveCSS('font-size', fontSize);
		const shell = ssh.channels.at(-1)!;
		shell.write(`fixture-before-${width}\r\n`);
		await browserExpect(rows).toContainText(`fixture-before-${width}`);
		if (width === 320) {
			await compactKeyboard.click();
			await browserExpect(keyboard).toBeVisible();
		}
		const tabSize = await tab.boundingBox();
		const nav = workspace.locator('.workspace-navigation');
		const toolSize = width < 700 ? await nav.boundingBox() : null;
		const oldChannels = ssh.channels.length;
		const oldTunnels = proxy.tunnels.length;
		disconnectTerminal();
		const waiting = notice.getByRole('status', { name: 'SSH disconnected. Waiting to reconnect.' });
		await browserExpect(waiting).toBeVisible();
		await browserExpect(waiting).toHaveText('');
		await browserExpect(tab).toBeVisible();
		expect(await tab.boundingBox()).toEqual(tabSize);
		if (toolSize) expect(await nav.boundingBox()).toEqual(toolSize);
		expect((await list())[0]).toMatchObject({ id: session.id, terminal: 'lost', state: 'attached' });
		if (width === 320) {
			await browserExpect(keyboard.getByRole('button', { name: 'Esc', exact: true })).toBeDisabled();
			await browserExpect(compactKeyboard).toBeEnabled();
			await compactKeyboard.click();
			await browserExpect(keyboard).toBeHidden();
			await browserExpect(compactKeyboard).toBeDisabled();
		}
		if (output) await page.screenshot({ path: join(output, `${width}-ssh-lost.png`) });
		if (width === 320) await terminal.press('Enter');
		else await reconnect.click();
		await browserExpect(notice).toHaveCount(0);
		await browserExpect(tab).toHaveAttribute('aria-description', 'Connected');
		await browserExpect(rows).toHaveCSS('font-size', fontSize);
		expect((await list())[0]).toMatchObject({ id: session.id, terminal: 'running', state: 'attached' });
		expect(ssh.channels).toHaveLength(oldChannels + 1);
		expect(proxy.tunnels.slice(oldTunnels)).toEqual([proxy.authority]);
		const newShell = ssh.channels.at(-1)!;
		let input = '';
		newShell.on('data', (value: Buffer) => {
			input += value.toString();
		});
		newShell.write(`fixture-after-${width}\r\n`);
		await browserExpect(rows).toContainText(`fixture-before-${width}`);
		await browserExpect(rows).toContainText(`fixture-after-${width}`);
		await terminal.locator('.xterm-helper-textarea').press('q');
		await browserExpect.poll(() => input).toBe('q');
		if (output) await page.screenshot({ path: join(output, `${width}-ssh-recovered.png`) });
	}
	await browserExpect(retainedFile).toBeVisible();
	await browserExpect(workspace.locator('.metric-row')).toHaveCount(5);

	await page.setViewportSize({ width: 320, height: 800 });
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<boolean>();
	authenticate = () => {
		started.resolve();
		return finish.promise;
	};
	disconnectTerminal();
	await reconnect.click();
	try {
		await started.promise;
		await cancel.click();
		await until(async () => ssh.peers.size === 1 || undefined);
	} finally {
		finish.resolve(true);
	}
	await browserExpect(reconnect).toBeVisible();
	if (output) await page.screenshot({ path: join(output, '320-ssh-canceled.png') });
	expect(ssh.channels).toHaveLength(4);
	expect(proxy.tunnels).toHaveLength(7);
	expect((await list())[0].terminal).toBe('lost');

	authenticate = () => false;
	await reconnect.click();
	await browserExpect(notice.getByRole('status')).toContainText('Authentication failed');
	await browserExpect(reconnect).toBeVisible();
	if (output) await page.screenshot({ path: join(output, '320-ssh-authentication.png') });
	expect(ssh.channels).toHaveLength(4);
	expect(proxy.tunnels).toHaveLength(8);

	authenticate = () => true;
	const touchContext = await page
		.context()
		.browser()!
		.newContext({
			viewport: { width: 844, height: 390 },
			screen: { width: 844, height: 390 },
			storageState: await page.context().storageState(),
			locale: 'en-US',
			reducedMotion: 'reduce',
			ignoreHTTPSErrors: true,
			isMobile: true,
			hasTouch: true,
		});
	resources.defer(() => touchContext.close());
	const touch = await touchContext.newPage();
	touch.on('pageerror', (error) => pageErrors.push(error.message));
	await touch.goto(origin);
	await touch
		.locator('[data-tile="@nexus-terminal/workspace:applications:main"]')
		.getByRole('button', { name: 'Remote Terminal', exact: true })
		.and(touch.locator('button:not([aria-busy="true"])'))
		.tap();
	const landscape = touch.getByRole('region', { name: 'Remote Terminal', exact: true }).first();
	await landscape.getByRole('button', { name: 'Recoverable SSH', exact: true }).tap();
	await browserExpect(landscape.getByRole('tab', { name: 'Recoverable SSH', exact: true })).toHaveAttribute(
		'aria-description',
		'Connected',
	);
	await browserExpect(landscape.locator('.workspace-surface')).toHaveAttribute('data-profile', 'wide');
	const showKeyboard = landscape.getByRole('button', { name: 'Show keyboard', exact: true });
	const hideKeyboard = landscape.getByRole('button', { name: 'Hide keyboard', exact: true });
	const touchKeyboard = landscape.getByRole('toolbar', { name: 'Keyboard', exact: true });
	const up = touchKeyboard.getByRole('button', { name: 'Arrow up', exact: true });
	let touchInput = '';
	ssh.channels.at(-1)!.on('data', (chunk: Buffer) => {
		touchInput += chunk.toString();
	});
	await showKeyboard.tap();
	await browserExpect(touchKeyboard).toBeInViewport({ ratio: 1 });
	if (output) await touch.screenshot({ path: join(output, '844-touch-keyboard.png') });
	await up.tap();
	await browserExpect.poll(() => touchInput).toContain('\x1b[A');
	await hideKeyboard.tap();
	await browserExpect(touchKeyboard).toBeHidden();
	await showKeyboard.tap();
	await browserExpect(touchKeyboard).toBeVisible();

	authenticate = () => false;
	disconnectTerminal();
	await browserExpect(up).toBeDisabled();
	await browserExpect(hideKeyboard).toBeEnabled();
	await hideKeyboard.tap();
	await browserExpect(touchKeyboard).toBeHidden();
	await browserExpect(showKeyboard).toBeDisabled();
	if (output) await touch.screenshot({ path: join(output, '844-ssh-lost-keyboard-hidden.png') });
	expect(pageErrors).toEqual([]);
}, 90000);
