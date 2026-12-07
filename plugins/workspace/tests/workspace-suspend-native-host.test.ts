import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { expect as browserExpect } from '@playwright/test';
import ssh2 from 'ssh2';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { startBrowser } from '../../test/tests/browser-session';
import { pluginFixture, startHost } from '../../test/tests/host';
import { SessionHistoryPageSchema, SessionListResponseSchema } from '../src/shared/workspace-types';

const exec = promisify(execFile);

const resource = (name: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);

it.skipIf(!process.env.NEXUS_TEST_NATIVE_IMAGE)(
	'restores the foreground OpenSSH shell and pages, renames and exports its marked output',
	async () => {
		await using resources = new AsyncDisposableStack();
		const host = await startHost(
			resources,
			'@nexus-terminal/workspace',
			['ssh', 'credentials', 'connections', 'remote-tools', 'file-manager', 'workspace'].map((name) =>
				pluginFixture(new URL('../../' + name + '/', import.meta.url), '@nexus-terminal/' + name),
			),
		);
		const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
		const privateKey = pair.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
		const key = ssh2.utils.parseKey(privateKey);
		if (key instanceof Error) throw key;
		const publicKey = key.type + ' ' + key.getPublicSSH().toString('base64');
		await exec(
			'docker',
			[
				'exec',
				'--user',
				'0',
				host.container,
				'sh',
				'-c',
				[
					'set -eu',
					'umask 077',
					'mkdir -p /run/sshd "$1"',
					'printf "%s\\n" "$2" > "$1/authorized_keys"',
					'ssh-keygen -q -t ed25519 -N "" -f "$1/host"',
					'printf "%s\\n" "Port 22022" "ListenAddress 127.0.0.1" "HostKey $1/host" "PidFile $1/pid" "AuthorizedKeysFile $1/authorized_keys" "StrictModes no" "PubkeyAuthentication yes" "PasswordAuthentication no" "KbdInteractiveAuthentication no" "UsePAM no" "PermitRootLogin yes" "Subsystem sftp internal-sftp" > "$1/config"',
					'/usr/sbin/sshd -f "$1/config"',
				].join('\n'),
				'fixture',
				'/tmp/nexus-workspace-suspend',
				publicKey,
			],
			{ timeout: 15000 },
		);
		const { id: credentialId } = z
			.object({ id: z.uuid() })
			.parse(
				await host.json(
					resource('credentials') + '/credentials',
					{ credential: { name: 'Suspend fixture', username: 'root', type: 'privateKey', privateKey } },
					'POST',
					201,
				),
			);
		await host.json(
			resource('connections') + '/connections',
			{
				connection: {
					name: 'Retained SSH',
					type: 'ssh',
					host: '127.0.0.1',
					port: 22022,
					credentialId,
					tags: [],
				},
			},
			'POST',
			201,
		);

		const { page, origin } = await startBrowser(resources, host.origin, {
			viewport: { width: 390, height: 800 },
			hasTouch: true,
			isMobile: true,
			locale: 'en-US',
			reducedMotion: 'reduce',
		});
		page.setDefaultTimeout(8000);
		let dropAttachment: (() => Promise<unknown>) | undefined;
		await page.routeWebSocket(/\/terminal\?sessionId=/u, (browserSocket) => {
			const hostSocket = browserSocket.connectToServer();
			dropAttachment = () => Promise.all([hostSocket.close({ code: 4000 }), browserSocket.close({ code: 4000 })]);
		});

		const setHidden = (value: boolean) =>
			page.evaluate((hidden) => {
				Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
				Object.defineProperty(document, 'visibilityState', {
					configurable: true,
					value: hidden ? 'hidden' : 'visible',
				});
				document.dispatchEvent(new Event('visibilitychange'));
			}, value);

		await page.goto(origin);
		await page.getByLabel('Username', { exact: true }).fill('owner');
		await page.getByLabel('Password', { exact: true }).fill('sdk-fixture-password');
		await page.getByRole('button', { name: 'Sign in', exact: true }).click();
		await page
			.locator('[data-tile="@nexus-terminal/workspace:applications:main"]')
			.getByRole('button', { name: 'Remote Terminal', exact: true })
			.click();
		const workspace = page.getByRole('region', { name: 'Remote Terminal', exact: true }).first();
		await workspace.getByRole('button', { name: 'Retained SSH', exact: true }).click();
		await page.getByRole('button', { name: 'Trust and connect', exact: true }).click();
		const tab = workspace.getByRole('tab', { name: 'Retained SSH', exact: true });
		const terminal = workspace.locator('.workspace-terminal:visible');
		const rows = terminal.locator('.xterm-rows');
		const input = terminal.locator('.xterm-helper-textarea');
		await browserExpect(tab).toHaveAttribute('aria-description', 'Connected');

		const send = async (command: string) => {
			await input.focus();
			await page.keyboard.insertText(command);
			await input.press('Enter');
		};

		await send("stty -echo; printf 'mark-baseline-%s\\n' ready");
		await browserExpect(rows).toContainText('mark-baseline-ready');
		await tab.click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Mark for suspend', exact: true }).click();
		await browserExpect(tab).toHaveAttribute('aria-description', 'Marked for suspend');
		await send(
			"W1_FIXTURE=same-shell; printf 'shell-before-%s\\n' \"$$\"; for i in $(seq 1 1850); do printf 'retained-%04d %048d\\n' \"$i\" 0; done; printf 'output-done-%s\\n' now",
		);
		await browserExpect(rows).toContainText('output-done-now');
		const api = resource('workspace');

		const list = async () => SessionListResponseSchema.parse(await host.json(api + '/sessions')).items;

		const [marked] = await list();
		expect(marked.outputLogId).toBeDefined();

		await setHidden(true);
		expect(dropAttachment).toBeDefined();
		await dropAttachment!();
		await browserExpect.poll(async () => (await list())[0]?.state, { timeout: 15_000 }).toBe('suspended');
		await browserExpect(tab).toHaveCount(1);
		await setHidden(false);
		await browserExpect(tab).toHaveAttribute('aria-description', 'Marked for suspend');
		await browserExpect.poll(async () => (await list())[0]?.state).toBe('attached');
		const [resumed] = await list();
		expect(resumed.id).toBe(marked.id);
		expect(resumed.attachmentId).not.toBe(marked.attachmentId);
		await send('printf \'restored-%s-%s\\n\' "$W1_FIXTURE" "$$"');
		await browserExpect(rows).toContainText(/restored-same-shell-\d+/u);
		await browserExpect(workspace.getByRole('tab', { name: 'Retained SSH', exact: true })).toHaveCount(1);

		await page.setViewportSize({ width: 1440, height: 840 });
		await browserExpect(workspace.locator('.workspace-surface:visible')).toHaveAttribute('data-profile', 'wide');
		await workspace.getByRole('button', { name: 'Suspended sessions', exact: true }).click();
		const manager = page.getByRole('dialog', { name: 'Suspended sessions' });
		await browserExpect(manager).toContainText('Connected · marked for suspend');
		await manager.getByRole('button', { name: 'Retained output · Retained SSH' }).click();
		const history = page.getByRole('dialog', { name: 'Retained output' });
		const scroll = history.locator('.workspace-output-history');
		await browserExpect(scroll).toContainText('output-done-now');
		await browserExpect(scroll).not.toContainText('retained-0001');
		await browserExpect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

		const gap = () => scroll.evaluate((element) => element.scrollHeight - element.scrollTop);

		const olderResponse = page.waitForResponse((value) => {
			const url = new URL(value.url());
			return url.pathname.endsWith('/history') && url.searchParams.has('before');
		});

		const before = await scroll.evaluate((element) => {
			element.scrollTop = 0;
			return element.scrollHeight;
		});
		const olderPage = SessionHistoryPageSchema.parse(await (await olderResponse).json());
		await browserExpect(scroll).toContainText('retained-1000');
		expect(await gap()).toBeCloseTo(before, 0);
		let cursor = olderPage.before;
		while (cursor !== null) {
			const offset = String(cursor);
			const [response] = await Promise.all([
				page.waitForResponse((value) => {
					const url = new URL(value.url());
					return url.pathname.endsWith('/history') && url.searchParams.get('before') === offset;
				}),
				history.getByRole('button', { name: 'Load older output' }).click(),
			]);
			expect(response.status()).toBe(200);
			const result = SessionHistoryPageSchema.parse(await response.json());
			expect(result.before === null || result.before < cursor).toBe(true);
			cursor = result.before;
		}
		await browserExpect(scroll).toContainText('retained-0001');
		const contents = await scroll.innerText();
		const pid = contents.match(/shell-before-(\d+)/u)?.[1];
		expect(pid).toBeDefined();
		expect(contents).toContain('restored-same-shell-' + pid);
		expect(contents.match(/retained-0001\b/gu)).toHaveLength(1);
		await history.getByRole('button', { name: 'Cancel', exact: true }).click();
		await manager.getByRole('button', { name: 'Rename session · Retained SSH' }).click();
		const rename = page.getByRole('dialog', { name: 'Rename session' });
		await rename.getByRole('textbox', { name: 'Session name' }).fill('Retention verified');
		await rename.getByRole('button', { name: 'Save', exact: true }).click();
		const exportButton = manager.getByRole('button', { name: 'Export session log · Retention verified' });
		await browserExpect(exportButton).toBeVisible();
		await page.setViewportSize({ width: 320, height: 800 });
		await browserExpect(exportButton).toBeInViewport({ ratio: 1 });
		const downloading = page.waitForEvent('download');
		await exportButton.click();
		const download = await downloading;
		expect(download.suggestedFilename()).toMatch(/^ssh-Retention-verified-/u);
		if (!process.env.NEXUS_TEST_CDP) {
			const data = await readFile(await download.path(), 'utf8');
			expect(data).toContain('retained-0001');
			expect(data).toContain('restored-same-shell-' + pid);
		}
	},
	90_000,
);
