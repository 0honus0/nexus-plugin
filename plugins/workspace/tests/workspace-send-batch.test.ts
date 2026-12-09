import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as browserExpect } from '@playwright/test';
import { expect, it, vi } from 'vitest';
import type { SendFiles } from '../../file-manager/src/shared/workspace-file-operation-types';
import { startBrowser } from '../../test/tests/browser-session.js';
import { collectBrowserErrors } from '../../test/tests/browser-checks.js';
import { pluginFixture, startHost } from '../../test/tests/host.js';
import { startWorkspaceSsh } from './fixtures/workspace-ssh.js';

const path = (name: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);

const plugin = '@nexus-terminal/workspace';

it('sends to saved targets without workspace tabs, verifies each SSH host, and applies upload decisions by batch', async () => {
	await using resources = new AsyncDisposableStack();
	const directory = await mkdtemp(join(tmpdir(), 'nexus-transfer-batch-'));
	resources.defer(() => rm(directory, { recursive: true, force: true }));
	const [source, first, second, missing] = ['source', 'first', 'second', 'missing'].map((name) =>
		join(directory, name),
	);
	await Promise.all(
		[source, join(first, 'out'), join(second, 'out'), join(second, 'override'), missing].map((item) =>
			mkdir(item, { recursive: true }),
		),
	);
	await writeFile(join(source, 'send.txt'), 'same source bytes');
	await writeFile(join(source, 'occupied-a.txt'), 'keep A');
	await writeFile(join(source, 'occupied-b.txt'), 'keep B');
	await writeFile(join(source, 'stop-a.txt'), 'blocked source A');
	await writeFile(join(source, 'stop-b.txt'), 'blocked source B');
	const releaseReads = Promise.withResolvers<void>();
	let blocked = 0;
	const [originSsh, firstSsh, secondSsh, missingSsh] = await Promise.all(
		[source, first, second, missing].map((root, index) =>
			startWorkspaceSsh(resources, root, {
				sftpOnly: index > 0,

				async beforeRead(path) {
					if (index || !/stop-[ab]\.txt$/u.test(path)) return;
					blocked++;
					await releaseReads.promise;
				},
			}),
		),
	);
	resources.defer(() => releaseReads.resolve());
	const host = await startHost(
		resources,
		plugin,
		['ssh', 'credentials', 'connections', 'remote-tools', 'file-manager', 'workspace'].map((name) =>
			pluginFixture(new URL(`../../${name}/`, import.meta.url), '@nexus-terminal/' + name),
		),
	);
	const credential = (await host.json(
		path('credentials') + '/credentials',
		{ credential: { name: 'Transfer batch', type: 'password', username: 'fixture', password: 'fixture-only' } },
		'POST',
		201,
	)) as { id: string };
	const connections = new Map<string, string>();
	for (const [name, ssh, tags] of [
		['Transfer source', originSsh, []],
		['First saved host', firstSsh, ['Batch']],
		['Second saved host', secondSsh, ['Batch']],
		['Missing destination', missingSsh, ['Batch']],
	] as const) {
		const result = (await host.json(
			path('connections') + '/connections',
			{
				connection: {
					name,
					host: 'sdk-repository.test',
					port: ssh.port,
					type: 'ssh',
					credentialId: credential.id,
					tags,
				},
			},
			'POST',
			201,
		)) as { id: string };
		connections.set(name, result.id);
	}

	const { page, origin } = await startBrowser(resources, host.origin, {
		viewport: { width: 1280, height: 900 },
		locale: 'en-US',
		reducedMotion: 'reduce',
	});
	const errors = collectBrowserErrors(page);
	page.setDefaultTimeout(10000);
	await page.goto(origin);
	await page.getByLabel('Username', { exact: true }).fill('owner');
	await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await page.getByRole('button', { name: 'Remote Terminal', exact: true }).first().click();
	const workspace = page.getByRole('region', { name: 'Remote Terminal', exact: true }).first();
	const identity = page.getByRole('dialog', { name: 'Verify server identity', exact: true });
	await workspace.getByRole('button', { name: 'Transfer source', exact: true }).click();
	await identity.getByRole('button', { name: 'Trust and connect', exact: true }).click();

	await workspace.locator('[data-file-path="/send.txt"]').click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Send to server', exact: true }).click();
	const send = page.getByRole('dialog', { name: 'Send to server', exact: true });
	await browserExpect(send.getByRole('checkbox', { name: 'Transfer source', exact: true })).toHaveCount(0);
	const group = send.getByRole('checkbox', { name: 'Select servers in Batch', exact: true });
	await send.getByRole('textbox', { name: 'Find a server or tag' }).fill('Batch');
	await send.getByRole('checkbox', { name: 'First saved host' }).check();
	await browserExpect(group).toHaveAttribute('aria-checked', 'mixed');
	await group.click();
	await browserExpect(group).toBeChecked();
	await send.getByRole('textbox', { name: 'Shared directory' }).fill('/out');
	await send.getByRole('button', { name: 'Edit directory for Second saved host' }).click();
	await send.getByRole('textbox', { name: 'Individual directory' }).fill('/override');
	await send.getByRole('button', { name: 'Apply', exact: true }).click();
	await send.getByRole('combobox', { name: 'Transfer method' }).click();
	await page.getByRole('option', { name: 'SFTP', exact: true }).click();
	const accepted = page.waitForResponse((response) => response.url().endsWith('/files/send'));
	await send.getByRole('button', { name: 'Send to 3', exact: true }).click();
	const response = await accepted;
	expect(response.status(), await response.text()).toBe(202);
	const body = await response.json();
	expect(body.tasks).toHaveLength(3);
	expect(new Set(body.tasks.map((task: { batchId: string }) => task.batchId)).size).toBe(1);
	const request = response.request().postDataJSON() as SendFiles;
	expect(
		Object.fromEntries(request.targets.map(({ connectionId, destination }) => [connectionId, destination])),
	).toEqual({
		[connections.get('First saved host')!]: '/out',
		[connections.get('Second saved host')!]: '/override',
		[connections.get('Missing destination')!]: '/out',
	});
	const replay = await page.request.post(response.url(), {
		data: { ...request, targets: request.targets.toReversed() },
	});
	expect(replay.status(), await replay.text()).toBe(202);
	expect(await replay.json()).toEqual(body);
	const changedTargets = request.targets.map((target, index) =>
		index === 0 ? { ...target, destination: '/another' } : target,
	);
	const conflictResponse = await page.request.post(response.url(), { data: { ...request, targets: changedTargets } });
	expect(conflictResponse.status()).toBe(409);
	await browserExpect(send).toHaveCount(0);
	const center = page.getByRole('dialog', { name: 'Transfers', exact: true });
	const details = page.getByRole('dialog', { name: 'Transfer details', exact: true });
	const results = details.getByRole('list', { name: 'Transfer route', exact: true });

	const receiver = (name: string) => results.getByRole('listitem', { name: 'Receiver' }).filter({ hasText: name });

	for (const [name, ssh, state] of [
		['First saved host', firstSsh, 'Completed'],
		['Second saved host', secondSsh, 'Completed'],
		['Missing destination', missingSsh, 'Failed'],
	] as const) {
		await receiver(name)
			.getByRole('button', { name: 'Failed · ' + name, exact: true })
			.click();
		await page
			.getByRole('dialog', { name, exact: true })
			.getByRole('button', { name: 'Verify server identity', exact: true })
			.click();
		await browserExpect(identity.getByLabel(ssh.fingerprint, { exact: true })).toBeVisible();
		await identity.getByRole('button', { name: 'Trust and connect', exact: true }).click();
		await browserExpect(identity).toHaveCount(0);
		await browserExpect(receiver(name)).toContainText(state);
	}
	await browserExpect(details.getByText(/SFTP relay/u)).toBeVisible();
	await receiver('Missing destination').getByRole('button', { name: 'Failed · Missing destination' }).click();
	const issue = page.getByRole('dialog', { name: 'Missing destination', exact: true });
	await browserExpect(issue).toContainText('The destination folder does not exist or the path is not a folder.');
	await issue.press('Escape');
	expect(await readFile(join(first, 'out', 'send.txt'), 'utf8')).toBe('same source bytes');
	expect(await readFile(join(second, 'override', 'send.txt'), 'utf8')).toBe('same source bytes');
	expect(await readdir(join(second, 'out'))).toEqual([]);
	await vi.waitFor(() => expect([firstSsh, secondSsh, missingSsh].map(({ peers }) => peers.size)).toEqual([0, 0, 0]));
	for (const target of [firstSsh, secondSsh, missingSsh])
		expect(target.terminalRequests).toEqual({ pty: 0, shell: 0, exec: 0 });
	const sessions = (await host.json(path('file-manager') + '/sessions')) as { items: { id: string; name: string }[] };
	expect(sessions.items.map(({ name }) => name)).toEqual(['Transfer source']);

	await details.getByRole('button', { name: 'Collapse', exact: true }).click();
	const upload = workspace.locator('input[type="file"]:not([webkitdirectory])').first();
	await upload.setInputFiles([
		{ name: 'occupied-a.txt', mimeType: 'text/plain', buffer: Buffer.from('replace A') },
		{ name: 'occupied-b.txt', mimeType: 'text/plain', buffer: Buffer.from('replace B') },
		{ name: 'fresh.txt', mimeType: 'text/plain', buffer: Buffer.from('new bytes') },
	]);
	const conflict = page.getByRole('dialog', { name: 'File already exists', exact: true });
	await center.getByRole('button', { name: 'View issue', exact: true }).click();
	await browserExpect(conflict).toBeVisible();
	await conflict.getByRole('checkbox', { name: 'Apply this choice to remaining conflicts in this batch' }).check();
	await conflict.getByRole('button', { name: 'Skip', exact: true }).click();
	await browserExpect(conflict).toHaveCount(0);
	await vi.waitFor(async () => expect(await readFile(join(source, 'fresh.txt'), 'utf8')).toBe('new bytes'));
	expect(await readFile(join(source, 'occupied-a.txt'), 'utf8')).toBe('keep A');
	expect(await readFile(join(source, 'occupied-b.txt'), 'utf8')).toBe('keep B');
	const releaseUploadConflict = Promise.withResolvers<void>();
	await page.route(
		(url) => url.pathname.endsWith('/file') && url.searchParams.get('path') === '/occupied-a.txt',
		async (route) => {
			if (route.request().method() !== 'PUT') return route.fallback();
			const response = await route.fetch();
			if (response.status() === 409) await releaseUploadConflict.promise;
			await route.fulfill({ response });
		},
	);
	const conflictingUpload = center
		.getByRole('article')
		.filter({ has: page.getByRole('button', { name: 'occupied-a.txt', exact: true }) })
		.filter({ hasText: 'Waiting for conflict decision' });
	const viewUploadIssue = conflictingUpload.getByRole('button', { name: 'View issue', exact: true });
	try {
		await upload.setInputFiles([
			{ name: 'occupied-a.txt', mimeType: 'text/plain', buffer: Buffer.from('overwrite next batch') },
		]);
		await browserExpect(conflictingUpload).toBeVisible();
		await browserExpect(viewUploadIssue).toHaveCount(0);
	} finally {
		releaseUploadConflict.resolve();
	}
	await viewUploadIssue.click();
	await browserExpect(conflict).toBeVisible();
	await browserExpect(conflict.getByRole('checkbox')).not.toBeChecked();
	await conflict.getByRole('button', { name: 'Overwrite', exact: true }).click();
	await vi.waitFor(async () =>
		expect(await readFile(join(source, 'occupied-a.txt'), 'utf8')).toBe('overwrite next batch'),
	);
	await center.getByRole('button', { name: 'Collapse', exact: true }).click();
	await browserExpect(center).toHaveCount(0);

	async function enqueue(file: string, names: string[]) {
		const result = (await host.json(
			path('file-manager') + '/sessions/' + sessions.items[0].id + '/files/send',
			{
				batchId: randomUUID(),
				paths: ['/' + file],
				targets: names.map((name) => ({ connectionId: connections.get(name), destination: '/out' })),
				method: 'sftp',
			},
			'POST',
			202,
		)) as { tasks: { id: string }[] };
		return result.tasks.map(({ id }) => id);
	}

	await workspace.getByRole('button', { name: 'stop-a.txt', exact: true }).click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Send to server', exact: true }).click();
	for (const name of ['First saved host', 'Second saved host'])
		await send.getByRole('checkbox', { name, exact: true }).check();
	await send.getByRole('textbox', { name: 'Shared directory' }).fill('/out');
	await send.getByRole('combobox', { name: 'Transfer method' }).click();
	await page.getByRole('option', { name: 'SFTP', exact: true }).click();
	const acceptedA = page.waitForResponse((item) => item.url().endsWith('/files/send'));
	await send.getByRole('button', { name: 'Send to 2', exact: true }).click();
	const startedA = await acceptedA;
	expect(startedA.status(), await startedA.text()).toBe(202);
	const batchA = ((await startedA.json()) as { tasks: { id: string }[] }).tasks.map(({ id }) => id);
	const batchB = await enqueue('stop-b.txt', ['First saved host']);
	try {
		await vi.waitFor(() => expect(blocked).toBeGreaterThanOrEqual(3), { timeout: 12_000 });
		await browserExpect(details).toBeVisible();
		const cancel = page.getByRole('dialog', { name: 'Cancel transfer?', exact: true });
		const member = results.getByRole('button', { name: 'Cancel transfer · First saved host', exact: true });
		const cancelOne = page.waitForRequest((item) => item.url().endsWith('/transfers/cancel'));
		await member.press('Enter');
		await cancel.getByRole('button', { name: 'Cancel transfer', exact: true }).click();
		expect((await cancelOne).postDataJSON()).toEqual({ ids: [batchA[0]] });
		await browserExpect(receiver('First saved host')).toContainText(/Canceling|Canceled/u);
		await browserExpect(receiver('Second saved host')).toContainText('Transferring');
		await details.getByRole('button', { name: 'Back to Active', exact: true }).click();
		const cancelGroups = page.waitForRequest((item) => item.url().endsWith('/transfers/cancel'));
		const cancelAll = center.getByRole('button', { name: 'Cancel all transfers', exact: true });
		await cancelAll.click();
		await cancel.getByRole('button', { name: 'Cancel transfer', exact: true }).click();
		expect((await cancelGroups).postDataJSON().ids.sort()).toEqual([batchA[1], batchB[0]].sort());
		await browserExpect(center).toBeVisible();
		await browserExpect(cancelAll).toBeDisabled();
		releaseReads.resolve();
		await center.getByRole('tab', { name: 'History', exact: true }).click();
		const canceled = center
			.getByRole('article')
			.filter({ has: page.getByRole('img', { name: 'Canceled', exact: true }) });
		await browserExpect(canceled.filter({ hasText: 'stop-a.txt' })).toBeVisible({ timeout: 15_000 });
		await browserExpect(canceled.filter({ hasText: 'stop-b.txt' })).toBeVisible({ timeout: 15_000 });
		expect(await readdir(join(first, 'out'))).toEqual(['send.txt']);
		expect(await readdir(join(second, 'out'))).toEqual([]);
	} finally {
		releaseReads.resolve();
	}
	expect(errors).toEqual([]);
}, 120_000);
