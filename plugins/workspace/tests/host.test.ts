import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { expect as browserExpect } from '@playwright/test';
import WebSocket from 'ws';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { pluginFixture, setEnabled, startHost, until } from '../../test/tests/host.js';
import { startBrowser } from '../../test/tests/browser-session.js';
import { collectBrowserErrors, expectFormFields } from '../../test/tests/browser-checks.js';
import { startWorkspaceSsh } from './fixtures/workspace-ssh.js';
import {
	verifyFileMutations,
	verifyPredictiveEcho,
	verifyQuickCommands,
	verifyTerminalMouseCoordinates,
	verifyTerminalSelection,
	verifyWorkspaceAppearance,
	verifyWorkspacePanels,
	verifyWorkspaceSessionPresentation,
	verifyWorkspaceTransfers,
} from './browser/workspace-browser-checks.js';
import { BackgroundSnapshotSchema } from '../src/shared/workspace-background-types.js';
import { WorkspaceLayoutResponseSchema, WorkspaceLayoutSchema } from '../src/shared/workspace-layout-types.js';
import { SessionCreateResultSchema, SessionListResponseSchema } from '../src/shared/workspace-types.js';
import {
	FileSessionListSchema,
	OpenFileSessionResultSchema,
} from '../../file-manager/src/shared/file-session-types.js';

const id = '@nexus-terminal/workspace';
const base = '/api/plugins/' + encodeURIComponent(id);
const fileBase = '/api/plugins/' + encodeURIComponent('@nexus-terminal/file-manager');
// The full workflow drives hundreds of Playwright actions over the network when using remote CDP.
const workflowTimeout = process.env.NEXUS_TEST_CDP ? 180_000 : 90_000;

const resource = (name: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);

it(
	'installs and opens Workspace, confirms a host key and streams terminal and file data',
	runWorkspace,
	workflowTimeout,
);

async function runWorkspace() {
	await using resources = new AsyncDisposableStack();
	const host = await startHost(resources, id, [
		...['ssh', 'credentials', 'connections', 'remote-tools', 'file-manager'].map((name) =>
			pluginFixture(new URL('../../' + name + '/', import.meta.url), '@nexus-terminal/' + name),
		),
		pluginFixture(new URL('../', import.meta.url), id),
	]);
	const directory = await mkdtemp(join(tmpdir(), 'nexus-workspace-ssh-'));
	resources.defer(() => rm(directory, { recursive: true, force: true }));
	const content = Buffer.from('example file');
	await writeFile(join(directory, 'file.txt'), content);
	await writeFile(join(directory, 'blocked.txt'), content);
	await mkdir(join(directory, 'prefetch-fixture'));
	await writeFile(join(directory, 'prefetch-fixture', 'prefetched.txt'), content);
	const readStarted = Promise.withResolvers<void>();
	const releaseRead = Promise.withResolvers<void>();
	const { fingerprint, channels, peers, port } = await startWorkspaceSsh(resources, directory, {
		async beforeRead(path) {
			if (path !== '/blocked.txt') return;
			readStarted.resolve();
			await releaseRead.promise;
		},
	});
	const destination = await mkdtemp(join(tmpdir(), 'nexus-workspace-destination-'));
	resources.defer(() => rm(destination, { recursive: true, force: true }));
	const target = await startWorkspaceSsh(resources, destination);
	resources.defer(releaseRead.resolve);

	const credential = z.object({ id: z.uuid() }).parse(
		await host.json(
			resource('credentials') + '/credentials',
			{
				credential: { name: 'Fixture', username: 'fixture', password: 'fixture-only', type: 'password' },
			},
			'POST',
			201,
		),
	);
	const connection = z.object({ id: z.uuid() }).parse(
		await host.json(
			resource('connections') + '/connections',
			{
				connection: {
					name: 'Workspace test SSH',
					host: 'sdk-repository.test',
					port: port,
					type: 'ssh',
					credentialId: credential.id,
					tags: [],
				},
			},
			'POST',
			201,
		),
	);
	await host.json(
		resource('connections') + '/connections',
		{
			connection: {
				name: 'Closed SSH port',
				host: '127.0.0.1',
				port: 1,
				type: 'ssh',
				credentialId: credential.id,
				tags: [],
			},
		},
		'POST',
		201,
	);
	for (const [type, port] of [
		['rdp', 3389],
		['vnc', 5900],
	] as const) {
		await host.json(
			resource('connections') + '/connections',
			{ connection: { name: `${type.toUpperCase()} fixture`, host: 'desktop.test', port, type } },
			'POST',
			201,
		);
	}

	expect(await host.json(base + '/layouts/compact')).toEqual({ layout: null });
	expect(await host.json(base + '/catalog')).toMatchObject({ commands: [], themes: [] });
	expect(await host.json(base + '/appearance')).toMatchObject({ image: null, presets: [] });
	const layout = WorkspaceLayoutSchema.parse({
		version: 4,
		locked: true,
		dock: {
			grid: { width: 640, height: 480, orientation: 'HORIZONTAL', root: { type: 'branch', data: [] } },
			panels: {},
		},
	});
	await host
		.request(base + '/layouts/compact', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(layout),
		})
		.then((response) => expect(response.status).toBe(204));
	expect(WorkspaceLayoutResponseSchema.parse(await host.json(base + '/layouts/compact')).layout).toEqual(layout);
	expect(await host.json(base + '/layouts/wide')).toEqual({ layout: null });
	expect((await host.request(base + '/layouts/medium')).status).toBe(400);
	const favoriteCatalog = await host.json(
		fileBase + '/favorites',
		{ name: 'Fixture path', path: '/prefetch-fixture' },
		'POST',
		200,
	);
	expect(favoriteCatalog).toMatchObject({
		items: [{ name: 'Fixture path', path: '/prefetch-fixture', lastUsedAt: null }],
	});
	const {
		items: [favorite],
	} = z.object({ items: z.array(z.object({ id: z.uuid() })) }).parse(favoriteCatalog);
	expect(await host.json(fileBase + '/favorites/' + favorite.id + '/use', undefined, 'POST')).toMatchObject({
		items: [{ id: favorite.id, lastUsedAt: expect.any(Number) }],
	});

	const png = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/1xsAAAAASUVORK5CYII=',
		'base64',
	);
	const imageUpload = await host.request(base + '/appearance/image', {
		method: 'PUT',
		headers: { 'content-type': 'application/octet-stream', 'if-match': '0' },
		body: new Uint8Array(png),
	});
	expect(imageUpload.status).toBe(200);
	const appearance = BackgroundSnapshotSchema.parse(await imageUpload.json());
	expect(appearance.image?.mime).toBe('image/png');
	const imageDownload = await host.request(base + '/appearance/image/' + appearance.image!.id);
	expect(Buffer.from(await imageDownload.arrayBuffer())).toEqual(png);

	const initial = SessionCreateResultSchema.parse(
		await host.json(base + '/sessions', { connectionId: connection.id }),
	);
	expect(initial.result).toEqual({ state: 'confirm-host', fingerprint });

	const { page, origin: browserOrigin } = await startBrowser(resources, host.origin, {
		viewport: { width: 1600, height: 1000 },
		locale: 'en-US',
		reducedMotion: 'reduce',
	});
	page.setDefaultTimeout(8000);
	const browserErrors = collectBrowserErrors(page);

	const homeAsset = Promise.withResolvers<void>();
	const sessionAsset = Promise.withResolvers<void>();
	const catalog = Promise.withResolvers<void>();
	let statusSample = Promise.withResolvers<void>();
	const saveFavorite = Promise.withResolvers<void>();
	const handshakeStarted = Promise.withResolvers<void>();
	const releaseHandshake = Promise.withResolvers<void>();
	const layoutReads: string[] = [];
	const layoutPath = base + '/layouts/';
	page.on('request', (request) => {
		const { pathname } = new URL(request.url());
		if (request.method() === 'GET' && pathname.startsWith(layoutPath))
			layoutReads.push(pathname.slice(layoutPath.length));
	});
	await page.route('**' + base + '/sessions', async (route) => {
		if (route.request().method() === 'POST' && route.request().postDataJSON().connectionId === connection.id) {
			handshakeStarted.resolve();
			await releaseHandshake.promise;
		}
		await route.continue();
	});
	await page.routeWebSocket('**/status?*', (socket) => {
		const server = socket.connectToServer();
		server.onMessage(async (message) => {
			await statusSample.promise;
			socket.send(message);
		});
	});
	let catalogAvailable = false;
	let requestedSession = false;
	await page.route(/\/WorkspaceApp-[^/]+\.js$/u, async (route) => {
		await homeAsset.promise;
		await route.continue();
	});
	await page.route(/\/WorkspaceSessionTabs-[^/]+\.js$/u, async (route) => {
		requestedSession = true;
		await sessionAsset.promise;
		await route.continue();
	});
	await page.route('**' + fileBase + '/favorites', async (route) => {
		if (route.request().method() === 'POST') await saveFavorite.promise;
		await route.continue();
	});
	await page.route(
		'**/api/plugins/' + encodeURIComponent('@nexus-terminal/connections') + '/catalog',
		async (route) => {
			await catalog.promise;
			if (catalogAvailable) await route.continue();
			else await route.fulfill({ status: 503, json: { code: 'CONNECTIONS_OPERATION_FAILED' } });
		},
	);

	await page.goto(browserOrigin);
	await page.getByLabel('Username', { exact: true }).fill('owner');
	await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	const tile = page.locator('[data-tile="@nexus-terminal/workspace:applications:main"]');
	await tile.getByRole('button', { name: 'Remote Terminal', exact: true }).click();
	const workspace = page.getByRole('region', { name: 'Remote Terminal', exact: true }).first();
	const opening = workspace.getByRole('status', { name: 'Opening Remote Terminal…', exact: true });
	await browserExpect(opening).toBeVisible();
	await browserExpect(opening).toHaveText('');
	homeAsset.resolve();
	const catalogLoading = workspace.getByRole('status', { name: 'Loading connections…', exact: true });
	await browserExpect(catalogLoading).toBeVisible();
	await browserExpect(catalogLoading).toHaveText('');
	await browserExpect(workspace.getByText('Add a server and link a credential in Connections first.')).toHaveCount(0);
	expect(requestedSession).toBe(false);

	catalog.resolve();
	const catalogNotice = page.locator('[data-ui=toast]');
	await browserExpect(catalogNotice.getByText('Could not load connections.')).toBeVisible();
	await browserExpect(workspace.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
	catalogAvailable = true;
	await catalogNotice.getByRole('button', { name: 'Retry', exact: true }).click();
	await browserExpect(workspace.getByText('Workspace test SSH', { exact: true })).toBeVisible();
	await browserExpect.poll(() => requestedSession).toBe(true);
	expect(layoutReads).toEqual([]);
	await browserExpect(workspace.getByText('RDP fixture', { exact: true })).toHaveCount(0);
	await browserExpect(workspace.getByText('VNC fixture', { exact: true })).toHaveCount(0);
	await workspace.getByRole('button', { name: 'Add connection', exact: true }).click();
	const connectionDialog = page.getByRole('dialog', { name: 'Add SSH connection' });
	const commandInput = connectionDialog.getByRole('textbox', { name: 'Auto parse' });
	const importCommand = connectionDialog.getByRole('button', { name: 'Apply', exact: true });
	const hostInput = connectionDialog.getByRole('textbox', { name: 'Host', exact: true });
	await commandInput.fill('ssh -p 0 browser.example.test');
	await importCommand.click();
	await browserExpect(commandInput).toHaveAttribute('aria-invalid', 'true');
	await browserExpect(hostInput).toHaveValue('');
	await commandInput.fill('ssh -p 2222 browser.example.test');
	await importCommand.click();
	await browserExpect(hostInput).toHaveValue('browser.example.test');
	await browserExpect(connectionDialog.getByRole('spinbutton', { name: 'Port', exact: true })).toHaveValue('2222');
	await connectionDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
	await browserExpect(connectionDialog).toBeHidden();

	const groupHeading = workspace.locator('.connection-group__heading');
	const groupCount = groupHeading.locator('.ui-count');
	await browserExpect(groupCount).toHaveText('2');
	await browserExpect(groupCount).toHaveCSS('border-radius', '6px');
	const headingBounds = (await groupHeading.boundingBox())!;
	const countBounds = (await groupCount.boundingBox())!;
	expect(countBounds.x + countBounds.width).toBeCloseTo(headingBounds.x + headingBounds.width - 8, 0);
	await browserExpect(groupHeading).toHaveAttribute('aria-expanded', 'true');
	await groupHeading.click();
	await browserExpect(groupHeading).toHaveAttribute('aria-expanded', 'false');
	await browserExpect(workspace.getByRole('button', { name: 'Workspace test SSH', exact: true })).toHaveCount(0);
	const search = workspace.getByRole('textbox', { name: 'Search name, address or tag' });
	const addConnection = workspace.getByRole('button', { name: 'Add connection', exact: true });
	await browserExpect(addConnection).toHaveCount(1);
	await search.fill('unmatched host');
	await browserExpect(workspace.getByText('No matching connections', { exact: true })).toBeVisible();
	await browserExpect(workspace.getByText('No SSH connections yet', { exact: true })).toHaveCount(0);
	await browserExpect(addConnection).toHaveCount(1);
	await search.fill('Workspace test SSH');
	await browserExpect(groupHeading).toHaveAttribute('aria-expanded', 'true');
	await browserExpect(workspace.getByRole('button', { name: 'Workspace test SSH', exact: true })).toBeVisible();
	await search.clear();
	await browserExpect(groupHeading).toHaveAttribute('aria-expanded', 'false');
	await groupHeading.click();

	const toolbar = workspace.locator('.connection-directory-toolbar');
	await browserExpect(toolbar.getByRole('combobox')).toHaveCount(0);
	const inputBounds = await toolbar.locator('[data-ui="input"]').boundingBox();
	const addBounds = await addConnection.boundingBox();
	expect(addBounds!.height).toBe(inputBounds!.height);
	expect(addBounds!.y).toBe(inputBounds!.y);
	expect(addBounds!.x).toBeGreaterThanOrEqual(inputBounds!.x + inputBounds!.width);

	const refused = page.waitForResponse(
		(response) => new URL(response.url()).pathname === base + '/sessions' && response.status() === 502,
	);
	await workspace.getByRole('button', { name: 'Closed SSH port', exact: true }).click();
	expect(await (await refused).json()).toMatchObject({ code: 'SSH_CONNECTION_REFUSED' });
	await browserExpect(
		page
			.locator('[data-ui="toast"]')
			.getByText('The TCP connection was refused. Check the port and whether SSH is listening.'),
	).toBeVisible();

	await workspace.getByRole('button', { name: 'Workspace test SSH', exact: true }).click();
	const confirmation = page.getByRole('dialog', { name: 'Verify server identity' });
	try {
		await handshakeStarted.promise;
		await browserExpect.poll(() => layoutReads).toEqual(['wide']);
		await browserExpect(confirmation).toHaveCount(0);
	} finally {
		releaseHandshake.resolve();
	}
	await browserExpect(confirmation.getByLabel(fingerprint, { exact: true })).toBeVisible();
	await confirmation.getByRole('button', { name: 'Trust and connect' }).click();
	await browserExpect(opening).toBeVisible();
	sessionAsset.resolve();
	await browserExpect(workspace.locator('.xterm')).toBeVisible();
	expect(layoutReads).toEqual(['wide']);
	await expectFormFields(workspace.locator('.workspace-terminal'));
	try {
		const loading = workspace.locator('.status-loading[role="status"]');
		await browserExpect(loading).toBeVisible();
		await browserExpect(loading).toHaveText('');
		await browserExpect(loading.locator('.status-loading-card')).toHaveCount(5);
		await browserExpect(
			workspace.getByRole('button', { name: 'Copy server address: sdk-repository.test' }),
		).toBeVisible();
	} finally {
		statusSample.resolve();
	}
	await until(async () => {
		const { items } = SessionListResponseSchema.parse(await host.json(base + '/sessions'));
		return items.some((item) => item.state === 'attached') || undefined;
	});

	const favoriteEditor = page.getByRole('dialog', { name: 'Edit favorite', exact: true });
	try {
		await workspace.getByRole('button', { name: 'Favorite paths', exact: true }).click();
		const addFavorite = page.getByRole('menuitem', { name: 'Save current path', exact: true });
		await browserExpect(addFavorite).toBeEnabled();
		await addFavorite.click();
		await browserExpect(favoriteEditor).toBeVisible();
		await favoriteEditor
			.locator('label[for]')
			.filter({ hasText: /^Remote path$/u })
			.click();
		await browserExpect(favoriteEditor.getByRole('textbox', { name: 'Remote path', exact: true })).toBeFocused();
		await expectFormFields(favoriteEditor);
		await favoriteEditor.getByRole('button', { name: 'Save', exact: true }).click();
		await browserExpect(favoriteEditor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
	} finally {
		saveFavorite.resolve();
	}
	await browserExpect(favoriteEditor).toHaveCount(0);
	expect(await host.json(fileBase + '/favorites')).toMatchObject({
		items: expect.arrayContaining([expect.objectContaining({ name: '/', path: '/' })]),
	});

	channels[0].write('audit selectable');
	await verifyTerminalSelection(workspace);
	await verifyWorkspacePanels(page, workspace, host);
	const commandBytes: Buffer[] = [];
	channels[0].on('data', (chunk: Buffer) => commandBytes.push(Buffer.from(chunk)));
	await verifyTerminalMouseCoordinates(
		workspace,
		(data) => channels[0].write(data),
		() => Buffer.concat(commandBytes).toString('utf8'),
	);
	commandBytes.length = 0;
	await verifyQuickCommands(page, workspace, host, () => Buffer.concat(commandBytes).toString('utf8'));
	await verifyPredictiveEcho(page, workspace, channels[0]);
	const sourceId = await verifyWorkspaceSessionPresentation(page, workspace, host, () => {
		statusSample = Promise.withResolvers<void>();
		return statusSample.resolve;
	});
	await verifyWorkspaceAppearance(page, workspace, host);
	await verifyFileMutations(page, workspace, directory);

	const destinationConnection = z.object({ id: z.uuid() }).parse(
		await host.json(
			resource('connections') + '/connections',
			{
				connection: {
					name: 'Workspace transfer destination',
					host: 'sdk-repository.test',
					port: target.port,
					type: 'ssh',
					credentialId: credential.id,
					tags: [],
				},
			},
			'POST',
			201,
		),
	);
	const destinationSession = OpenFileSessionResultSchema.parse(
		await host.json(fileBase + '/sessions', {
			connectionId: destinationConnection.id,
			hostKeyFingerprint: target.fingerprint,
		}),
	);
	if (destinationSession.result.state !== 'opened') throw new Error('WORKSPACE_TEST_DESTINATION_NOT_CREATED');
	const destinationCookie = (await page.context().cookies()).map(({ name, value }) => name + '=' + value).join('; ');
	const destinationSocket = new WebSocket(
		host.origin.replace(/^http/u, 'ws') +
			fileBase +
			'/file-session?sessionId=' +
			destinationSession.result.session.id,
		{
			headers: { cookie: destinationCookie },
			handshakeTimeout: 5000,
		},
	);
	resources.defer(() => destinationSocket.terminate());
	await once(destinationSocket, 'open', { signal: AbortSignal.timeout(5000) });
	const source = SessionListResponseSchema.parse(await host.json(base + '/sessions')).items.find(
		({ id }) => id === sourceId,
	);
	expect(source).toMatchObject({ connectionId: connection.id, state: 'attached', terminal: 'running' });
	const sourceFile = await until(async () =>
		FileSessionListSchema.parse(await host.json(fileBase + '/sessions')).items.find(
			({ connectionId }) => connectionId === connection.id,
		),
	);
	const transferErrorStart = browserErrors.length;
	await verifyWorkspaceTransfers(page, workspace, {
		sourceId: sourceFile.id,
		destinationId: destinationSession.result.session.id,
		directory: destination,
		readStarted: readStarted.promise,
		releaseRead: releaseRead.resolve,
	});

	// The intentionally aborted upload must report exactly one expected error.
	expect(browserErrors.slice(transferErrorStart)).toEqual([
		expect.stringMatching(/source: @nexus-terminal\/file-manager, code: WORKSPACE_OPERATION_FAILED\}/u),
	]);
	browserErrors.splice(transferErrorStart, 1);

	const created = SessionCreateResultSchema.parse(
		await host.json(base + '/sessions', {
			connectionId: connection.id,
		}),
	);
	if (created.result.state !== 'created') throw new Error('WORKSPACE_TEST_SESSION_NOT_CREATED');
	const { id: sessionId } = created.result.session;

	const cookies = await page.context().cookies();
	const cookie = cookies.map(({ name, value }) => name + '=' + value).join('; ');
	const terminal = new WebSocket(host.origin.replace(/^http/u, 'ws') + base + '/terminal?sessionId=' + sessionId, {
		headers: { cookie },
		handshakeTimeout: 3000,
	});
	resources.defer(() => terminal.terminate());
	const snapshot = once(terminal, 'message', { signal: AbortSignal.timeout(5000) });
	await once(terminal, 'open', { signal: AbortSignal.timeout(5000) });
	const [frame, binary] = await snapshot;
	expect(binary).toBe(false);
	expect(JSON.parse(frame.toString())).toMatchObject({ type: 'snapshot', closed: false });
	const chunk = once(terminal, 'message', { signal: AbortSignal.timeout(5000) });
	channels.at(-1)!.write('fixture-output');
	const [output, isBinary] = await chunk;
	expect(isBinary).toBe(true);
	expect(output.toString()).toBe('fixture-output');

	const fileConnection = OpenFileSessionResultSchema.parse(
		await host.json(fileBase + '/sessions', { connectionId: connection.id }),
	).result;
	if (fileConnection.state !== 'opened') throw new Error('FILE_TEST_SESSION_NOT_CREATED');
	const fileSessionId = fileConnection.session.id;
	const file = fileBase + '/sessions/' + fileSessionId + '/file?path=%2Ffile.txt';
	const head = await host.request(file, { method: 'HEAD' });
	expect(head.status).toBe(200);
	expect(head.headers.get('content-length')).toBe(String(content.length));
	const range = await host.request(file, { headers: { range: 'bytes=0-6' } });
	expect(range.status).toBe(206);
	expect(await range.text()).toBe('example');

	const upload = await host.request(fileBase + '/sessions/' + fileSessionId + '/file?path=%2Fupload.txt&size=6', {
		method: 'PUT',
		headers: { 'content-type': 'application/octet-stream' },
		body: 'upload',
	});
	expect(upload.status).toBe(204);
	expect(await readFile(join(directory, 'upload.txt'), 'utf8')).toBe('upload');
	expect((await host.request(fileBase + '/sessions/' + fileSessionId, { method: 'DELETE' })).status).toBe(204);

	const attachmentId = SessionListResponseSchema.parse(await host.json(base + '/sessions')).items.find(
		(session) => session.id === sessionId,
	)?.attachmentId;
	const suspended = await host.json(base + '/sessions/' + sessionId + '/suspend', { attachmentId });
	expect(suspended).toMatchObject({ state: 'suspended' });
	const resumed = new WebSocket(terminal.url + '&resume=1', { headers: { cookie }, handshakeTimeout: 3000 });
	resources.defer(() => resumed.terminate());
	const [resumedSnapshot] = await once(resumed, 'message', { signal: AbortSignal.timeout(5000) });
	expect(JSON.parse(resumedSnapshot.toString())).toMatchObject({ type: 'snapshot' });

	resumed.terminate();
	await until(async () => {
		const { items } = SessionListResponseSchema.parse(await host.json(base + '/sessions'));
		return items.some((item) => item.id === sessionId && item.state === 'disconnected') || undefined;
	});
	await page.reload();
	await tile
		.getByRole('button', { name: 'Remote Terminal', exact: true })
		.and(page.locator('button:not([aria-busy="true"])'))
		.click();
	const [appearanceReload] = await Promise.all([
		page.waitForResponse((response) => new URL(response.url()).pathname === base + '/appearance'),
		workspace.getByRole('button', { name: 'Workspace test SSH', exact: true }).click(),
	]);
	await browserExpect(workspace.locator('.xterm')).toBeVisible();
	expect(appearanceReload.status()).toBe(200);
	await browserExpect(workspace.locator('.workspace-file-list')).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
	const reconnectedSurface = workspace.locator('.workspace-surface');
	const reconnectedRows = reconnectedSurface.locator('.xterm-rows');
	const viewport = page.viewportSize()!;

	const savedFont = async (profile: 'compact' | 'wide') => {
		const { layout } = WorkspaceLayoutResponseSchema.parse(await host.json(base + '/layouts/' + profile));
		expect(layout?.scales?.terminal).toBeTypeOf('number');
		return layout?.scales?.terminal;
	};

	const wideFont = await savedFont('wide');
	const compactFont = await savedFont('compact');
	expect(wideFont).not.toEqual(compactFont);
	await browserExpect(reconnectedRows).toHaveCSS('font-size', `${wideFont}px`);
	await page.setViewportSize({ width: 390, height: viewport.height });
	await browserExpect(reconnectedSurface).toHaveAttribute('data-profile', 'compact');
	await browserExpect(reconnectedRows).toHaveCSS('font-size', `${compactFont}px`);
	await page.setViewportSize(viewport);

	await setEnabled(host, '@nexus-terminal/connections', false);
	await browserExpect(workspace).toBeVisible();
	await browserExpect(workspace.locator('.xterm')).toHaveCount(0);
	await browserExpect(workspace.getByText('Connections is disabled', { exact: true })).toBeVisible();
	await browserExpect(workspace.getByRole('button', { name: 'Enable', exact: true })).toBeVisible();
	await browserExpect(catalogLoading).toHaveCount(0);
	await until(async () => (peers.size === 0 && target.peers.size === 0) || undefined);
	await setEnabled(host, '@nexus-terminal/connections', true);
	await browserExpect(workspace.getByRole('button', { name: 'Workspace test SSH', exact: true })).toBeVisible();
	await setEnabled(host, id, false);
	await until(async () => peers.size === 0 || undefined);
	await browserExpect(workspace).toHaveCount(0);
	expect(browserErrors).toEqual([]);
}
