import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { devices, expect, type CDPSession, type Locator, type Page } from '@playwright/test';
import { CredentialSchema } from '../../credentials/src/shared/credentials-types.js';
import { ConnectionSchema } from '../../connections/src/shared/connection-types.js';
import { startBrowser } from '../../test/tests/browser-session.js';
import { pluginFixture, reload, setEnabled, startHost } from '../../test/tests/host.js';
import { DesktopSessionResponseSchema } from '../src/shared/desktop-session.js';

const exec = promisify(execFile);
const desktopId = '@nexus-terminal/remote-desktop';
const target = 'desktop-target';
const gateway = 'desktop-gateway';
const password = 'nexus-local-fixture';
const display = { width: 1280, height: 720, dpi: 96 };
const screenshotDirectory = process.env.NEXUS_TEST_DESKTOP_SCREENSHOTS;

const api = (name: string) => '/api/plugins/' + encodeURIComponent('@nexus-terminal/' + name);

async function docker(...args: string[]): Promise<string> {
	const { stdout } = await exec('docker', args, { timeout: 10000 });
	return stdout.trim();
}

async function startFixtures(resources: AsyncDisposableStack) {
	const network = 'nexus-desktop-test-' + randomUUID().slice(0, 8);
	await docker('network', 'create', network);
	resources.defer(async () => {
		await docker('network', 'rm', network);
	});

	async function container(alias: string, image: string): Promise<string> {
		const id = await docker('run', '--detach', '--network', network, '--network-alias', alias, image);
		resources.defer(async () => {
			await docker('rm', '--force', '--volumes', id);
		});
		return id;
	}

	const server = await container(target, process.env.NEXUS_TEST_DESKTOP_IMAGE ?? 'nexus-desktop-test:fixtures');
	const gatewayServer = await container(gateway, process.env.NEXUS_TEST_GUACD_IMAGE ?? 'guacamole/guacd:1.6.0');
	await expect
		.poll(
			() =>
				docker('top', server, '-eo', 'pid,args').then(
					(processes) => /^\s*\d+\s+xterm -title Nexus-VNC-fixture\b/m.test(processes),
					() => false,
				),
			{ timeout: 10000 },
		)
		.toBe(true);
	return { network, server, gatewayServer };
}

function connectionCard(window: Locator, name: string): Locator {
	return window.getByRole('button', { name: 'Connect to ' + name, exact: true });
}

async function chooseMode(window: Locator, mode: string, touchscreen = false): Promise<void> {
	const group = window.getByRole('group', { name: 'Connection method', exact: true });
	const control = group.getByRole('button', { name: mode, exact: true });
	if (touchscreen) await control.tap();
	else await control.click();
}

async function pinVisibleToolbar(page: Page, window: Locator, touchscreen = false): Promise<void> {
	await revealToolbar(page, window, touchscreen);
	const pin = window.getByRole('button', { name: 'Pin toolbar', exact: true });
	await expect(pin).toBeVisible();
	if ((await pin.getAttribute('aria-pressed')) === 'true') return;
	if (touchscreen) await pin.tap();
	else await pin.click();
}

async function revealToolbar(page: Page, window: Locator, touchscreen = false): Promise<void> {
	const toolbar = window.locator('.remote-desktop-toolbar');
	if ((await toolbar.getAttribute('data-hidden')) === null) return;
	const handle = window.getByRole('button', { name: 'Show remote desktop controls', exact: true });
	if (touchscreen) await handle.tap();
	else {
		await expect(handle).toBeVisible();
		const bounds = (await handle.boundingBox())!;
		await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 3);
	}
	await expect(toolbar).toBeVisible();
}

async function enterFullscreen(page: Page, button: Locator, touchscreen = false): Promise<void> {
	// Headed Chromium requires the selected tab even when CDP delivers a trusted click.
	await page.bringToFront();
	if (touchscreen) await button.tap();
	else await button.click();
}

async function dismissNotice(page: Page, message: string | RegExp, timeout?: number): Promise<string> {
	const toast = page.locator('[data-ui="toast"]').filter({ hasText: message });
	await expect(toast).toBeVisible({ timeout });
	const text = await toast.locator('.ui-toast__message').innerText();
	await toast.locator('.ui-toast__close').click();
	return text;
}

async function verifyCertificateDialog(dialog: Locator, endpoint: string): Promise<void> {
	await expect(dialog.locator('header')).toHaveText('Verify the RDP certificate');
	await expect(dialog.locator('header').getByRole('button', { name: 'Close', exact: true })).toBeVisible();
	await expect(dialog.getByText(endpoint, { exact: true })).toBeVisible();
	const actions = dialog.locator('.ui-dialog__footer button');
	await expect(actions).toHaveText(['Cancel', 'Always trust', 'Trust once']);
	await expect(async () => {
		const buttons = await actions.evaluateAll((elements) =>
			elements.map((element) => {
				const { top, width, height } = element.getBoundingClientRect();
				const style = getComputedStyle(element);
				return {
					top,
					width,
					height,
					label: element.textContent?.trim(),
					border: style.borderTopWidth,
					color: style.borderTopColor,
				};
			}),
		);
		assert.equal(buttons.length, 3);
		const [first] = buttons;
		assert.ok(first.width > 0 && first.height > 0);
		for (const button of buttons) {
			assert.ok(Math.abs(button.width - first.width) <= 1);
			assert.equal(button.height, first.height);
			assert.equal(button.top, first.top);
			assert.ok(
				Number.parseFloat(button.border) > 0 && button.color !== 'transparent',
				`${button.label} border ${button.border} ${button.color}`,
			);
		}
	}).toPass({ timeout: 5000 });
}

async function waitForPixels(canvas: Locator): Promise<void> {
	await expect(canvas).toBeVisible({ timeout: 15000 });
	await expect
		.poll(
			() =>
				canvas.evaluate((element: HTMLCanvasElement) => {
					const context = element.getContext('2d');
					if (!context || element.width < 100 || element.height < 100) return false;
					const { data } = context.getImageData(0, 0, element.width, element.height);
					for (let index = 0; index < data.length; index += 4) {
						if (data[index + 3] && data[index] + data[index + 1] + data[index + 2] > 20) return true;
					}
					return false;
				}),
			{ timeout: 15000 },
		)
		.toBe(true);
}

async function waitForRdpLogin(canvas: Locator): Promise<void> {
	await expect
		.poll(
			() =>
				canvas.evaluate((element: HTMLCanvasElement) => {
					const pixel = element.getContext('2d')?.getImageData(element.width - 15, 20, 1, 1).data;
					return !!pixel && pixel[0] + pixel[1] + pixel[2] < 30;
				}),
			{ timeout: 15000 },
		)
		.toBe(true);
}

async function verifyVncFitDuringWindowMotion(window: Locator, canvas: Locator): Promise<void> {
	const motion = await window
		.getByRole('button', { name: 'Maximize', exact: true })
		.evaluateHandle(async (button) => {
			const frame = button.closest('.application-window')!;
			(button as HTMLElement).click();
			await new Promise(requestAnimationFrame);
			const animation = frame.getAnimations()[0]!;
			animation.pause();
			animation.currentTime = 0;
			return animation;
		});

	const fits = () =>
		canvas.evaluate((element: HTMLCanvasElement) => {
			const screen = element.parentElement!;
			const scale = Math.min(screen.clientWidth / element.width, screen.clientHeight / element.height);
			return (
				Math.abs(element.clientWidth - element.width * scale) <= 1 &&
				Math.abs(element.clientHeight - element.height * scale) <= 1
			);
		});

	try {
		await expect.poll(fits).toBe(true);
	} finally {
		await motion.evaluate((animation) => animation.finish());
		await motion.dispose();
	}
	await expect.poll(fits).toBe(true);
	await window.getByRole('button', { name: 'Restore window', exact: true }).click();
	await window.evaluate((element) =>
		Promise.allSettled(element.getAnimations().map((animation) => animation.finished)),
	);
}

async function waitForMarker(server: string, marker: string): Promise<void> {
	await expect
		.poll(
			() =>
				docker('exec', server, 'test', '-f', marker).then(
					() => true,
					() => false,
				),
			{ timeout: 10000 },
		)
		.toBe(true);
}

async function verifyInput(page: Page, canvas: Locator, server: string, nativeRdp: boolean): Promise<string> {
	const bounds = await canvas.boundingBox();
	assert.ok(bounds);
	if (nativeRdp) {
		// The fixture uses the built-in xrdp sign-in panel under TLS.
		await page.mouse.click(bounds.x + bounds.width * 0.53, bounds.y + bounds.height * 0.59);
		await page.evaluate((text) => {
			const clipboardData = new DataTransfer();
			clipboardData.setData('text/plain', text);
			document.activeElement?.dispatchEvent(
				new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
			);
		}, password);
		await page.keyboard.press('Enter');
		await waitForRdpLogin(canvas);
	}
	const desktop = await canvas.boundingBox();
	assert.ok(desktop);
	await page.mouse.click(desktop.x + 50, desktop.y + 14);
	const marker = '/tmp/nexus-input-' + randomUUID();
	await page.keyboard.type(`printf '%s' "$DISPLAY" > ${marker}`, { delay: 4 });
	await page.keyboard.press('Enter');
	await waitForMarker(server, marker);
	const display = await docker('exec', server, 'cat', marker);
	assert.match(display, /^:\d+(?:\.\d+)?$/u);
	return display;
}

async function verifyClipboard(
	page: Page,
	launcher: Locator,
	server: string,
	display: string,
	protocol: 'RDP' | 'VNC',
	mode: 'Native' | 'Guacd',
): Promise<void> {
	const token = randomUUID();
	const sample = protocol === 'RDP' ? 'café 測試' : 'café ñ';
	const local = `local ${sample} ${token}\nsecond line`;
	const remote = `remote ${sample} ${token}\nsecond line`;
	const xclip = [
		'exec',
		server,
		'runuser',
		'-u',
		'desktop',
		'--',
		'env',
		`DISPLAY=${display}`,
		'XAUTHORITY=/home/desktop/.Xauthority',
	];

	const selection = (text: string) => Buffer.from(text, 'utf8').toString('base64');

	const dialog = page.getByRole('dialog', { name: 'Text clipboard', exact: true });
	await launcher.click();
	await expect(dialog).toBeVisible();
	const columns = await dialog
		.locator('.remote-desktop-text-clipboard')
		.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(' ').length);
	assert.equal(columns, 2);
	await page.evaluate((value) => navigator.clipboard.writeText(value), local);
	const browserLineEnding = (await page.evaluate(() => navigator.clipboard.readText())).includes('\r\n')
		? '\r\n'
		: '\n';
	const remoteInBrowser = selection(remote.replaceAll('\n', browserLineEnding));
	await dialog.getByRole('button', { name: 'Read local clipboard' }).click();
	await expect(dialog.getByRole('textbox', { name: 'Local text' })).toHaveValue(local);
	await dialog.getByRole('button', { name: 'Send to remote clipboard' }).click();
	await dismissNotice(page, 'Text sent. Paste it on the remote desktop.');
	await expect
		.poll(
			() =>
				docker(...xclip, 'sh', '-c', 'timeout 2 xclip -selection clipboard -out | base64 -w0').catch(() => ''),
			{ message: `${protocol} clipboard from browser to X11, exact UTF-8 bytes` },
		)
		.toBe(selection(local));
	await docker(
		...xclip,
		'sh',
		'-c',
		'printf %s "$1" | base64 -d | xclip -selection clipboard -in >/dev/null 2>&1',
		'clipboard',
		selection(remote),
	);
	await expect(dialog.getByRole('textbox', { name: 'Text from remote' })).toHaveValue(remote);
	await expect
		.poll(() => page.evaluate(() => navigator.clipboard.readText()).then(selection), {
			message: `${protocol} clipboard from X11 to browser, exact UTF-8 bytes`,
		})
		.toBe(remoteInBrowser);
	await page.evaluate(() => navigator.clipboard.writeText(''));
	await dialog.getByRole('button', { name: 'Copy to local clipboard' }).click();
	await dismissNotice(page, 'Copied to the local clipboard.');
	assert.equal(selection(await page.evaluate(() => navigator.clipboard.readText())), remoteInBrowser);
	if (protocol === 'VNC') {
		const cjk = '中文 · 日本語 · 한국어';
		await dialog.getByRole('textbox', { name: 'Local text' }).fill(cjk);
		await dialog.getByRole('button', { name: 'Send to remote clipboard' }).click();
		const outcome = await dismissNotice(page, /Latin-1 only|Text sent/u);
		const extended = outcome.startsWith('Text sent');
		if (mode === 'Guacd' || !extended) {
			assert.match(outcome, /Latin-1 only/u);
		} else {
			await expect
				.poll(() => docker(...xclip, 'sh', '-c', 'timeout 2 xclip -selection clipboard -out | base64 -w0'))
				.toBe(selection(cjk));
			await docker(
				...xclip,
				'sh',
				'-c',
				'printf %s "$1" | base64 -d | xclip -selection clipboard -in >/dev/null 2>&1',
				'clipboard',
				selection(cjk + ' ✓'),
			);
			await expect(dialog.getByRole('textbox', { name: 'Text from remote' })).toHaveValue(cjk + ' ✓');
			await expect
				.poll(() => page.evaluate(() => navigator.clipboard.readText()).then(selection))
				.toBe(selection(cjk + ' ✓'));
		}
		console.log(`${mode} VNC clipboard: ${extended ? 'extended UTF-8 CJK verified' : 'Latin-1 fallback verified'}`);
	}
	if (protocol === 'VNC' && mode === 'Native') {
		await page.evaluate(() => {
			for (const method of ['readText', 'writeText']) {
				Object.defineProperty(navigator.clipboard, method, {
					configurable: true,

					value: Promise.reject.bind(Promise, new DOMException('Denied', 'NotAllowedError')),
				});
			}
		});
		try {
			await dialog.getByRole('button', { name: 'Read local clipboard' }).click();
			await dismissNotice(page, 'Paste or type');
			await dialog.getByRole('button', { name: 'Copy to local clipboard' }).click();
			await dismissNotice(page, 'copy it manually');
			await expect(dialog.getByRole('textbox', { name: 'Text from remote' })).not.toBeEmpty();
		} finally {
			await page.evaluate(() => {
				Reflect.deleteProperty(navigator.clipboard, 'readText');
				Reflect.deleteProperty(navigator.clipboard, 'writeText');
			});
		}
	}
	await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
}

async function verifyMobileKeys(
	phone: Page,
	touch: CDPSession,
	window: Locator,
	server: string,
	composed: string,
): Promise<void> {
	const capture = '/tmp/nexus-mobile-keys-' + randomUUID();
	const bytes = Buffer.from('\t\x1b[D\x01\x1b[Z\x01' + composed + 'qdone', 'utf8');
	await phone.keyboard.insertText(
		`stty raw -echo; touch ${capture}.ready; timeout 8 bash -c 'IFS= read -r -d "|" value; printf %s "$value" > "$1"' capture ${capture}; stty sane`,
	);
	await phone.keyboard.press('Enter');
	await waitForMarker(server, capture + '.ready');
	await phone.keyboard.press('Tab');
	await phone.keyboard.press('ArrowLeft');
	await phone.keyboard.press('Control+a');
	const keys = window.getByRole('group', { name: 'Remote special keys' });
	await keys.getByRole('button', { name: 'Shift', exact: true }).tap();
	await keys.getByRole('button', { name: 'Tab', exact: true }).tap();
	await keys.getByRole('button', { name: 'Shift', exact: true }).tap();
	await keys.getByRole('button', { name: 'Ctrl', exact: true }).tap();
	await phone.keyboard.insertText('a');
	await keys.getByRole('button', { name: 'Ctrl', exact: true }).tap();
	await touch.send('Input.imeSetComposition', { text: 'e', selectionStart: 1, selectionEnd: 1 });
	await phone.keyboard.insertText(composed);
	await window.getByRole('textbox', { name: 'Remote keyboard input' }).evaluate((field) => {
		field.dispatchEvent(new CompositionEvent('compositionstart'));
		field.dispatchEvent(new CompositionEvent('compositionend', { data: 'q' }));
		field.dispatchEvent(new InputEvent('input', { data: 'q', inputType: 'insertFromComposition' }));
	});
	await phone.keyboard.insertText('done|');
	await expect
		.poll(() => docker('exec', server, 'base64', '-w0', capture).catch(() => ''), {
			message: 'Hardware Tab/arrow/Ctrl, touch Shift+Tab and a single IME commit reach X11',
		})
		.toBe(bytes.toString('base64'));
}

async function verifyMobileChinesePaste(phone: Page, window: Locator, server: string): Promise<void> {
	const result = '/tmp/nexus-mobile-paste-' + randomUUID();
	const text = '手機輸入：漢字測試';
	await phone.keyboard.insertText(`python3 /clipboard-target.py ${result} </dev/null >/dev/null 2>&1 &`);
	await phone.keyboard.press('Enter');
	await waitForMarker(server, result + '.ready');
	const keyboard = window.getByRole('button', { name: 'Keyboard', exact: true });
	await keyboard.tap();
	await window.getByRole('button', { name: 'Text clipboard', exact: true }).tap();
	const clipboard = phone.getByRole('dialog', { name: 'Text clipboard', exact: true });
	await clipboard.getByRole('textbox', { name: 'Local text' }).fill(text);
	await clipboard.getByRole('button', { name: 'Send to remote clipboard' }).tap();
	await dismissNotice(phone, 'Text sent. Paste it on the remote desktop.');
	await clipboard.getByRole('button', { name: 'Cancel', exact: true }).tap();
	await expect(clipboard).toHaveCount(0);
	await keyboard.tap();
	const keys = window.getByRole('group', { name: 'Remote special keys' });
	await keys.getByRole('button', { name: 'Paste on remote desktop (Ctrl+V)', exact: true }).tap();
	await expect
		.poll(() => docker('exec', server, 'base64', '-w0', result).catch(() => ''))
		.toBe(Buffer.from(text).toString('base64'));
	await waitForMarker(server, result + '.closed');
}

async function verifyTouchpad(page: Page, session: CDPSession, canvas: Locator, toggle: Locator): Promise<void> {
	const bounds = (await canvas.boundingBox())!;
	const x = Math.round(bounds.x + bounds.width * 0.2);
	const y = Math.round(bounds.y + bounds.height * 0.5);
	const pointer = { x: x + 48, y };
	await page.touchscreen.tap(pointer.x, pointer.y);
	await toggle.tap();
	await expect(toggle).toHaveAttribute('aria-pressed', 'true');
	const capture = await page.evaluateHandle(() => {
		const events: Array<{ type: string; x: number; buttons: number; button: number }> = [];
		const stop = new AbortController();
		for (const type of ['mousedown', 'mousemove', 'mouseup', 'wheel']) {
			window.addEventListener(
				type,
				(event) => {
					// noVNC forwards window-level releases back to its canvas.
					if (event instanceof MouseEvent && !event.isTrusted && event.target !== window) {
						events.push({ type, x: event.clientX, buttons: event.buttons, button: event.button });
					}
				},
				{ capture: true, signal: stop.signal },
			);
		}
		return { events, stop };
	});

	const send = (
		type: 'touchStart' | 'touchMove' | 'touchEnd',
		touchPoints: Array<{ x: number; y: number; id?: number }>,
	) => session.send('Input.dispatchTouchEvent', { type, touchPoints });

	const take = () => capture.evaluate(({ events }) => events.splice(0));

	try {
		await send('touchStart', [{ x, y }]);
		await send('touchMove', [{ x: x + 20, y }]);
		await send('touchEnd', []);
		assert.deepEqual(
			(await take()).map(({ type, x, buttons }) => [type, x, buttons]),
			[
				['mousemove', pointer.x, 0],
				['mousemove', pointer.x + 20, 0],
			],
		);

		await page.touchscreen.tap(x, y);
		await send('touchStart', [{ x, y }]);
		await send('touchMove', [{ x: x + 20, y }]);
		await send('touchEnd', []);
		const drag = await take();
		assert.ok(drag.some(({ type, buttons, x }) => type === 'mousemove' && buttons === 1 && x === pointer.x + 40));
		assert.deepEqual(
			drag.filter(({ type }) => type === 'mouseup').map(({ buttons }) => buttons),
			[0, 0],
		);

		const pair = [
			{ x, y, id: 0 },
			{ x: x + 24, y, id: 1 },
		];
		await send('touchStart', pair);
		await send('touchEnd', []);
		const right = await take();
		assert.ok(right.some(({ type, button, buttons }) => type === 'mousedown' && button === 2 && buttons === 2));
		assert.ok(right.some(({ type, button, buttons }) => type === 'mouseup' && button === 2 && buttons === 0));
		await send('touchStart', pair);
		await send(
			'touchMove',
			pair.map((point) => ({ ...point, y: point.y - 45 })),
		);
		await send('touchEnd', []);
		assert.ok((await take()).some(({ type }) => type === 'wheel'));

		await toggle.tap();
		await expect(toggle).toHaveAttribute('aria-pressed', 'false');
		await page.touchscreen.tap(x, y);
		assert.ok((await take()).some((event) => event.type === 'mousedown' && event.button === 0 && event.x === x));
	} finally {
		await capture.evaluate(({ stop }) => stop.abort());
		await capture.dispose();
	}
}

async function captureScreenshot(page: Page, name: string): Promise<void> {
	if (!screenshotDirectory) return;
	await mkdir(screenshotDirectory, { recursive: true });
	await page.screenshot({ path: join(screenshotDirectory, name + '.png') });
}

const combinations = [
	['VNC', 'Native'],
	['VNC', 'Guacd'],
	['RDP', 'Native'],
	['RDP', 'Guacd'],
] as const;

test(
	'real RDP and VNC render and accept input in both modes',
	{
		skip: process.env.NEXUS_TEST_REAL_DESKTOP !== '1',
		timeout: 210000,
	},
	async (t) => {
		await using resources = new AsyncDisposableStack();
		const { network, server, gatewayServer } = await startFixtures(resources);
		const host = await startHost(
			resources,
			desktopId,
			[
				pluginFixture(new URL('../../ssh/', import.meta.url), '@nexus-terminal/ssh'),
				pluginFixture(new URL('../../credentials/', import.meta.url), '@nexus-terminal/credentials'),
				pluginFixture(new URL('../../connections/', import.meta.url), '@nexus-terminal/connections'),
				pluginFixture(new URL('../', import.meta.url), desktopId),
			],
			{ network, guacamoleHost: gateway },
		);
		const base = api('remote-desktop');
		assert.deepEqual(await host.json(base + '/modes'), { guacamole: true });
		const credential = CredentialSchema.parse(
			await host.json(
				api('credentials') + '/credentials',
				{
					credential: { name: 'Desktop fixture', username: 'desktop', password, type: 'password' },
				},
				'POST',
				201,
			),
		);

		async function profile(name: string, type: 'rdp' | 'vnc', port: number, credentialId: string | null = null) {
			return ConnectionSchema.parse(
				await host.json(
					api('connections') + '/connections',
					{
						connection: {
							name,
							type,
							host: target,
							port,
							credentialId,
						},
					},
					'POST',
					201,
				),
			);
		}

		await profile('VNC fixture', 'vnc', 5907);
		const rdp = await profile('RDP fixture', 'rdp', 3389, credential.id);
		await profile('RDP without credentials', 'rdp', 3389);
		await profile('Unavailable VNC', 'vnc', 5917);
		const incorrect = Array.from({ length: 32 }, () => '00').join(':');
		const checked = DesktopSessionResponseSchema.parse(
			await host.json(base + '/sessions', {
				connectionId: rdp.id,
				mode: 'guacamole',
				display,
				trust: {
					host: target,
					port: 3389,
					fingerprint: incorrect,
					previousFingerprint: null,
					permanent: false,
				},
			}),
		).result;
		assert.equal(checked.kind, 'certificate');
		assert.notEqual(checked.fingerprint, incorrect);

		const browser = await startBrowser(resources, host.origin, {
			viewport: { width: 1280, height: 900 },
			locale: 'en-US',
		});
		const { page, origin } = browser;
		await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
		await page.goto(origin);
		await page.getByRole('textbox', { name: 'Username' }).fill('owner');
		await page.locator('input[type=password]').fill('sdk-fixture-password');
		await page.getByRole('button', { name: 'Sign in', exact: true }).click();

		const launcher = page.getByRole('button', { name: 'Remote Desktop', exact: true });
		const desktop = page.getByRole('region', { name: 'Remote Desktop', exact: true });

		const button = (name: string) => desktop.getByRole('button', { name, exact: true });

		const canvas = desktop.locator('.remote-desktop-viewport canvas').first();
		let opened = 0;
		let closed = 0;
		page.on('websocket', (socket) => {
			if (!new URL(socket.url()).pathname.endsWith('/desktop')) return;
			opened++;
			socket.on('close', () => closed++);
		});
		await launcher.click();
		await expect(desktop.getByRole('button', { name: 'Native', exact: true })).toHaveAttribute(
			'aria-pressed',
			'true',
		);

		const certificate = page.getByRole('dialog', { name: 'Verify the RDP certificate', exact: true });
		await connectionCard(desktop, 'RDP fixture').click();
		await expect(certificate.getByLabel(checked.fingerprint, { exact: true })).toBeVisible();
		await verifyCertificateDialog(certificate, `${checked.host}:${checked.port}`);
		await certificate.getByRole('button', { name: 'Close', exact: true }).click();
		await expect(certificate).toHaveCount(0);
		assert.equal(opened, 0);

		await t.test('hovering a tooltip keeps the floating toolbar open', async () => {
			await connectionCard(desktop, 'VNC fixture').click();
			await waitForPixels(canvas);
			const toolbar = desktop.locator('.remote-desktop-toolbar');
			try {
				await expect(toolbar).toBeHidden();
				await revealToolbar(page, desktop);
				await button('Disconnect').hover();
				const tip = page.getByRole('tooltip', { name: 'Disconnect', exact: true });
				await expect(tip).toBeVisible();
				await tip.hover();
				await expect(toolbar).toBeVisible();
				await expect(tip).toBeVisible();
				await page.mouse.move(15, 400);
				await expect(tip).toHaveCount(0);
				await expect(toolbar).toBeHidden();
			} finally {
				await revealToolbar(page, desktop);
				await button('Disconnect').click();
				await expect(canvas).toHaveCount(0);
				await expect.poll(() => closed).toBe(opened);
			}
		});

		for (const [protocol, mode] of combinations) {
			await t.test(protocol + ' / ' + mode, async (scenario) => {
				scenario.after(async () => {
					const clipboard = page.getByRole('dialog', { name: 'Text clipboard', exact: true });
					if (await clipboard.isVisible()) {
						await clipboard.getByRole('button', { name: 'Cancel', exact: true }).click();
					}
					await page.evaluate(async () => {
						if (document.fullscreenElement) await document.exitFullscreen();
					});
					if (await desktop.locator('.remote-desktop-controls').isVisible()) {
						await revealToolbar(page, desktop);
						await button('Disconnect').click();
					}
				});
				await chooseMode(desktop, mode);

				const before = opened;
				await connectionCard(desktop, protocol + ' fixture').click();
				if (protocol === 'RDP') {
					await expect(certificate.getByLabel(checked.fingerprint, { exact: true })).toBeVisible();
					assert.equal(opened, before);
					await certificate.getByRole('button', { name: 'Trust once' }).click();
				}
				await waitForPixels(canvas);
				if (protocol === 'VNC' && mode === 'Native') {
					await expect(desktop.locator('.remote-desktop-toolbar')).toBeHidden();
					await verifyVncFitDuringWindowMotion(desktop, canvas);
				}
				await pinVisibleToolbar(page, desktop);
				await expect(button('Touchpad mode')).toHaveCount(0);
				const remoteDisplay = await verifyInput(page, canvas, server, protocol === 'RDP' && mode === 'Native');
				await verifyClipboard(page, button('Text clipboard'), server, remoteDisplay, protocol, mode);
				const width = (await desktop.boundingBox())!.width;
				const toolbar = desktop.locator('.remote-desktop-toolbar');
				await enterFullscreen(page, button('Fullscreen'));
				await expect
					.poll(() =>
						page.evaluate(() => document.fullscreenElement?.classList.contains('remote-desktop-app')),
					)
					.toBe(true);
				await expect(toolbar).toBeHidden();
				await revealToolbar(page, desktop);
				if (protocol === 'RDP' && mode === 'Native') {
					await button('File clipboard').click();
					const files = page.getByRole('dialog', { name: 'File clipboard', exact: true });
					await expect(files).toBeVisible();
					assert.equal(
						await page.evaluate(() => {
							const panel = document.querySelector('[role=dialog]');
							return !!panel && document.fullscreenElement?.contains(panel);
						}),
						true,
					);
					await files.getByRole('button', { name: 'Cancel', exact: true }).click();
					await expect(files).toHaveCount(0);
					await expect(toolbar).toBeHidden();
					await revealToolbar(page, desktop);
				}
				await button('Exit fullscreen').click();
				await expect
					.poll(
						async () =>
							!(await page.evaluate(() => !!document.fullscreenElement)) &&
							Math.abs((await desktop.boundingBox())!.width - width) < 3,
					)
					.toBe(true);
				if (protocol === 'VNC' && mode === 'Native') {
					await captureScreenshot(page, 'desktop-1280-pointer');
					await button('Pin toolbar').click();
					await page.mouse.move(15, 400);
					await expect(toolbar).toBeHidden();
					await revealToolbar(page, desktop);
					await page.mouse.move(15, 400);
					await expect(toolbar).toBeHidden();
					await pinVisibleToolbar(page, desktop);
					await expect(button('Pin toolbar')).toHaveAttribute('aria-pressed', 'true');
				}
				await button('Disconnect').click();
				await expect(connectionCard(desktop, 'VNC fixture')).toBeEnabled();
				await expect(canvas).toHaveCount(0);
				await expect.poll(() => closed).toBe(opened);
				assert.equal(opened, before + 1);
			});
		}

		await t.test('pinning the floating toolbar leaves the RDP viewport unchanged', async () => {
			for (const mode of ['Native', 'Guacd']) {
				await chooseMode(desktop, mode);
				await connectionCard(desktop, 'RDP fixture').click();
				await certificate.getByRole('button', { name: 'Trust once' }).click();
				await waitForPixels(canvas);
				await pinVisibleToolbar(page, desktop);
				const viewport = desktop.locator('.remote-desktop-viewport');
				const toolbar = desktop.locator('.remote-desktop-toolbar');
				const surface = mode === 'Native' ? canvas : viewport.locator('.remote-desktop-guacamole > div');
				const initial = await viewport.boundingBox();
				const fixedToolbar = await toolbar.boundingBox();
				await button('Pin toolbar').click();
				await page.mouse.move(15, 400);
				await expect(toolbar).toBeHidden();
				assert.deepEqual(await viewport.boundingBox(), initial);
				await expect
					.poll(async () => {
						const frame = (await viewport.boundingBox())!;
						const picture = (await surface.boundingBox())!;
						return (
							Math.abs(picture.width - frame.width) <= 1 && Math.abs(picture.height - frame.height) <= 1
						);
					})
					.toBe(true);
				await revealToolbar(page, desktop);
				await expect.poll(() => toolbar.boundingBox()).toEqual(fixedToolbar);
				await pinVisibleToolbar(page, desktop);
				await button('Disconnect').click();
			}
		});

		await t.test('missing credentials surface an error before opening a socket', async () => {
			const before = opened;
			await button('Show connection issue for RDP without credentials').click();
			await dismissNotice(page, 'Select a password credential in Connections.');
			await expect(certificate).toHaveCount(0);
			assert.equal(opened, before);
		});

		await t.test('closed endpoint, retry and plugin stop during an active gateway session', async () => {
			await chooseMode(desktop, 'Guacd');
			await connectionCard(desktop, 'Unavailable VNC').click();
			await dismissNotice(page, 'The desktop connection failed.', 15000);
			await connectionCard(desktop, 'VNC fixture').click();
			await waitForPixels(canvas);
			await setEnabled(host, desktopId, false);
			await expect(desktop).toHaveCount(0);
			await expect.poll(() => closed).toBe(opened);

			await setEnabled(host, desktopId, true);
			await launcher.click();
			await chooseMode(desktop, 'Guacd');
			await connectionCard(desktop, 'VNC fixture').click();
			await waitForPixels(canvas);
			await button('Close application').click();
			await expect(desktop).toHaveCount(0);
			await expect.poll(() => closed).toBe(opened);
			await launcher.click();
			await expect(connectionCard(desktop, 'VNC fixture')).toBeEnabled();
			await reload(host, desktopId);
			await expect(desktop).toHaveCount(0);
		});

		const mobile = await startBrowser(resources, host.origin, { ...devices['Pixel 7'], locale: 'en-US' });
		const phone = mobile.page;
		phone.setDefaultTimeout(10_000);
		await phone.bringToFront();
		await phone.goto(mobile.origin);
		await phone.getByRole('textbox', { name: 'Username' }).fill('owner');
		await phone.locator('input[type=password]').fill('sdk-fixture-password');
		await phone.getByRole('button', { name: 'Sign in', exact: true }).tap();
		await phone.getByRole('button', { name: 'Remote Desktop', exact: true }).tap();
		const window = phone.getByRole('region', { name: 'Remote Desktop', exact: true });
		const remoteCanvas = window.locator('.remote-desktop-viewport canvas').first();
		const keyboard = window.getByRole('button', { name: 'Keyboard', exact: true });
		const toggle = window.getByRole('button', { name: 'Touchpad mode', exact: true });
		const field = window.getByRole('textbox', { name: 'Remote keyboard input', exact: true });
		const mobileCertificate = phone.getByRole('dialog', { name: 'Verify the RDP certificate', exact: true });
		const touch = await phone.context().newCDPSession(phone);
		const gatewayFrames: string[] = [];
		const portrait = phone.viewportSize()!;
		const disconnect = window.getByRole('button', { name: 'Disconnect', exact: true });
		let mobileOpened = 0;
		phone.on('websocket', (socket) => {
			if (!new URL(socket.url()).pathname.endsWith('/desktop')) return;
			mobileOpened++;
			socket.on('framesent', ({ payload }) => {
				if (typeof payload === 'string' && payload.startsWith('5.mouse,')) gatewayFrames.push(payload);
			});
		});

		await t.test('connection cards and mode switch fit at 320 and 390 pixels', async () => {
			const method = window.getByRole('group', { name: 'Connection method', exact: true });
			const rdpCard = connectionCard(window, 'RDP fixture');
			const vncCard = connectionCard(window, 'VNC fixture');
			await expect(rdpCard.locator('.connection-endpoint__address')).toHaveText(target + ':3389');
			await expect(vncCard.locator('.connection-endpoint__address')).toHaveText(target + ':5907');
			try {
				for (const width of [320, 390]) {
					await phone.setViewportSize({ ...portrait, width });
					await expect(method.getByRole('button', { name: 'Guacd' })).toBeInViewport();
					await expect(method.getByRole('button', { name: 'Native' })).toBeInViewport();
					const first = (await rdpCard.boundingBox())!;
					const second = (await vncCard.boundingBox())!;
					assert.ok(Math.abs(first.x - second.x) < 1);
					assert.ok(first.y + first.height <= second.y);
				}
			} finally {
				await phone.setViewportSize(portrait);
			}
		});

		await t.test('certificate details and actions fit at 320 and 390 pixels', async () => {
			try {
				for (const width of [320, 390]) {
					await phone.setViewportSize({ ...portrait, width });
					await connectionCard(window, 'RDP fixture').tap();
					try {
						await verifyCertificateDialog(mobileCertificate, `${checked.host}:${checked.port}`);
					} finally {
						await mobileCertificate.getByRole('button', { name: 'Cancel', exact: true }).tap();
					}
				}
			} finally {
				await phone.setViewportSize(portrait);
			}
		});

		for (const [protocol, mode] of combinations) {
			await t.test('touchscreen ' + protocol + ' / ' + mode, async (scenario) => {
				scenario.after(async () => {
					await phone.evaluate(async () => {
						if (document.fullscreenElement) await document.exitFullscreen();
					});
					await phone.setViewportSize(portrait);
					if (!(await window.locator('.remote-desktop-controls').isVisible())) return;
					await revealToolbar(phone, window, true);
					if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-pressed')) === 'true') {
						await toggle.tap();
					}
					if (await disconnect.isVisible()) await disconnect.tap();
				});
				await chooseMode(window, mode, true);
				await connectionCard(window, protocol + ' fixture').tap();
				if (protocol === 'RDP') {
					await mobileCertificate.getByRole('button', { name: 'Trust once' }).tap();
				}
				await waitForPixels(remoteCanvas);
				await pinVisibleToolbar(phone, window, true);
				await expect(keyboard).toBeVisible();
				await expect(toggle).toHaveAttribute('aria-pressed', 'false');
				assert.equal(
					await window.locator('.remote-desktop-toolbar').evaluate((toolbar) => {
						const bounds = toolbar.getBoundingClientRect();
						const controls = Array.from(toolbar.querySelectorAll('button'), (button) =>
							button.getBoundingClientRect(),
						);
						const rows = new Set(controls.map((control) => Math.round((control.top + control.bottom) / 2)));
						return (
							rows.size === 1 &&
							controls.every((control) => control.left >= bounds.left && control.right <= bounds.right)
						);
					}),
					true,
					'Connected portrait controls fit in one row',
				);
				if (protocol === 'RDP' && mode === 'Native') {
					const bounds = (await remoteCanvas.boundingBox())!;
					await phone.touchscreen.tap(bounds.x + bounds.width * 0.53, bounds.y + bounds.height * 0.59);
					await keyboard.tap();
					await expect(field).toBeFocused();
					await phone.keyboard.insertText(password);
					await phone.keyboard.press('Enter');
					await waitForRdpLogin(remoteCanvas);
					await keyboard.tap();
					await expect(field).not.toBeFocused();
				}

				const bounds = (await remoteCanvas.boundingBox())!;
				const toolbar = (await window.locator('.remote-desktop-toolbar').boundingBox())!;
				const insideDesktop = Math.max(bounds.y + bounds.height * 0.04, toolbar.y + toolbar.height + 4);
				assert.ok(insideDesktop < bounds.y + bounds.height);
				await phone.touchscreen.tap(bounds.x + bounds.width * 0.08, insideDesktop);
				if (mode === 'Guacd') {
					await expect
						.poll(() => gatewayFrames.splice(0).some((frame) => frame.endsWith(',1.1;')))
						.toBe(true);
				}
				await expect(field).not.toBeFocused();
				await keyboard.tap();
				await expect(field).toBeFocused();
				await expect(keyboard).toHaveAttribute('aria-pressed', 'true');

				const marker = '/tmp/nexus-mobile-' + randomUUID();
				await phone.keyboard.press('Control+u');
				if (protocol === 'VNC' && mode === 'Guacd') {
					await touch.send('Input.imeSetComposition', { text: 'test', selectionStart: 0, selectionEnd: 4 });
				}
				await phone.keyboard.insertText('touch ' + marker + 'x');
				await phone.keyboard.press('Backspace');
				await phone.keyboard.press('Enter');
				await waitForMarker(server, marker);
				// The xrdp fixture does not inject every Unicode keysym into X11.
				await verifyMobileKeys(phone, touch, window, server, protocol === 'RDP' ? 'Z' : 'é');
				if (protocol === 'RDP') await verifyMobileChinesePaste(phone, window, server);
				await keyboard.tap();
				await expect(field).not.toBeFocused();
				const beforeToggle = mobileOpened;
				await verifyTouchpad(phone, touch, remoteCanvas, toggle);
				assert.equal(mobileOpened, beforeToggle);

				if (protocol === 'VNC' && mode === 'Guacd') {
					const x = Math.round(bounds.x + bounds.width * 0.2);
					const y = Math.round(bounds.y + bounds.height * 0.35);
					await phone.touchscreen.tap(x + 40, y);
					await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
					try {
						await expect
							.poll(() => gatewayFrames.some((frame) => frame.endsWith(',1.4;')), {
								message: 'A long press away from the previous tap opens the remote context menu',
							})
							.toBe(true);
					} finally {
						await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
					}
					await touch.send('Input.dispatchTouchEvent', {
						type: 'touchStart',
						touchPoints: [
							{ x, y, id: 0 },
							{ x: x + 35, y, id: 1 },
						],
					});
					await touch.send('Input.dispatchTouchEvent', {
						type: 'touchMove',
						touchPoints: [
							{ x, y: y - 85, id: 0 },
							{ x: x + 35, y: y - 85, id: 1 },
						],
					});
					await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
					await expect.poll(() => gatewayFrames.some((frame) => /,(?:1\.8|2\.16);$/u.test(frame))).toBe(true);
					await phone.setViewportSize({ width: portrait.height, height: portrait.width });
					await expect(keyboard).toBeInViewport();
					const fullscreen = window.getByRole('button', { name: 'Fullscreen', exact: true });
					await enterFullscreen(phone, fullscreen, true);
					await expect
						.poll(() => phone.evaluate(() => !!document.fullscreenElement), {
							message: 'Enter fullscreen in landscape',
						})
						.toBe(true);
					await expect(window.locator('.remote-desktop-toolbar')).toBeHidden();
					await window.getByRole('button', { name: 'Show remote desktop controls', exact: true }).tap();
					await window.getByRole('button', { name: 'Exit fullscreen', exact: true }).tap();
					await expect
						.poll(() => phone.evaluate(() => !!document.fullscreenElement), {
							message: 'Exit fullscreen in landscape',
						})
						.toBe(false);
					await phone.setViewportSize(portrait);
				}

				await disconnect.tap();
				await expect(keyboard).toHaveCount(0);
				await expect(remoteCanvas).toHaveCount(0);
			});
		}

		await t.test('touchpad controls fit at 320 and 390 pixels when pinned, hidden or fullscreen', async () => {
			const toolbar = window.locator('.remote-desktop-toolbar');

			const button = (name: string) => window.getByRole('button', { name, exact: true });

			const pin = button('Pin toolbar');
			const handle = button('Show remote desktop controls');
			await chooseMode(window, 'Native', true);
			await connectionCard(window, 'RDP fixture').tap();
			await mobileCertificate.getByRole('button', { name: 'Trust once' }).tap();
			await waitForPixels(remoteCanvas);
			await pinVisibleToolbar(phone, window, true);
			await toggle.tap();
			await expect(toggle).toHaveAttribute('aria-pressed', 'true');
			await phone.bringToFront();
			for (const width of [320, 390]) {
				await phone.setViewportSize({ ...portrait, width });
				await expect(toggle).toBeInViewport();
				const layout = await toolbar.evaluate((element) => {
					const bounds = element.getBoundingClientRect();
					const controls = [...element.querySelectorAll('button')].map((node) =>
						node.getBoundingClientRect(),
					);
					return {
						rows: new Set(controls.map(({ top }) => Math.round(top))).size,
						fits: controls.every(({ left, right }) => left >= bounds.left && right <= bounds.right),
					};
				});
				assert.deepEqual(layout, { rows: 1, fits: true });
				const pinnedBar = await toolbar.boundingBox();
				await captureScreenshot(phone, 'touchpad-' + width + '-pinned');
				await pin.tap();
				const surface = (await remoteCanvas.boundingBox())!;
				await phone.touchscreen.tap(surface.x + surface.width / 2, surface.y + surface.height / 2);
				await expect(toolbar).toBeHidden();
				assert.equal(
					await handle.evaluate((element) => {
						const { left, top, width, height } = element.getBoundingClientRect();
						return (
							width >= 100 &&
							height >= 24 &&
							document.elementFromPoint(left + width / 2, top + 15) === element
						);
					}),
					true,
				);
				await captureScreenshot(phone, 'touchpad-' + width + '-hidden');
				await handle.tap();
				await expect(toggle).toBeInViewport();
				await expect.poll(() => toolbar.boundingBox()).toEqual(pinnedBar);
				await toggle.tap();
				await expect(toggle).toHaveAttribute('aria-pressed', 'false');
				await toggle.tap();
				await expect(toggle).toHaveAttribute('aria-pressed', 'true');
				await captureScreenshot(phone, 'touchpad-' + width + '-revealed');
				await pin.tap();
				await enterFullscreen(phone, button('Fullscreen'), true);
				await expect.poll(() => phone.evaluate(() => !!document.fullscreenElement)).toBe(true);
				await expect(toolbar).toBeHidden();
				await handle.tap();
				await expect(toggle).toBeInViewport();
				await toggle.tap();
				await expect(toggle).toHaveAttribute('aria-pressed', 'false');
				await toggle.tap();
				await expect(toggle).toHaveAttribute('aria-pressed', 'true');
				await captureScreenshot(phone, 'touchpad-' + width + '-fullscreen');
				await button('Exit fullscreen').tap();
				await expect.poll(() => phone.evaluate(() => !!document.fullscreenElement)).toBe(false);
			}
			await disconnect.tap();
			await button('Close application').tap();
			await expect(window).toHaveCount(0);
			await phone.getByRole('button', { name: 'Remote Desktop', exact: true }).tap();
			await chooseMode(window, 'Native', true);
			await connectionCard(window, 'VNC fixture').tap();
			await expect(toggle).toHaveAttribute('aria-pressed', 'true');
			await enterFullscreen(phone, button('Fullscreen'), true);
			await expect.poll(() => phone.evaluate(() => !!document.fullscreenElement)).toBe(true);
			const bounds = (await remoteCanvas.boundingBox())!;
			await phone.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
			await expect(window.locator('.remote-desktop-vnc-touch-pointer')).toBeVisible();
			await captureScreenshot(phone, 'touchpad-390-vnc-fullscreen-pointer');
			await handle.tap();
			await button('Exit fullscreen').tap();
			await expect.poll(() => phone.evaluate(() => !!document.fullscreenElement)).toBe(false);
			await toggle.tap();
			await disconnect.tap();
			await phone.setViewportSize(portrait);
		});

		await t.test('text clipboard and special keys fit at 320 and 390 pixels', async () => {
			await chooseMode(window, 'Native', true);
			await connectionCard(window, 'VNC fixture').tap();
			await waitForPixels(remoteCanvas);
			const clipboard = phone.getByRole('dialog', { name: 'Text clipboard', exact: true });
			try {
				for (const width of [320, 390]) {
					await phone.setViewportSize({ ...portrait, width });
					await window.getByRole('button', { name: 'Text clipboard', exact: true }).tap();
					await expect(clipboard).toBeVisible();
					assert.equal(
						await clipboard
							.locator('.remote-desktop-text-clipboard')
							.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(' ').length),
						1,
					);
					await captureScreenshot(phone, 'text-clipboard-' + width);
					await clipboard.getByRole('button', { name: 'Cancel', exact: true }).tap();
					await expect(clipboard).toHaveCount(0);
					await keyboard.tap();
					await expect(phone.getByRole('group', { name: 'Remote special keys' })).toBeInViewport();
					await captureScreenshot(phone, 'remote-keys-' + width);
					await keyboard.tap();
				}
			} finally {
				if (await clipboard.isVisible())
					await clipboard.getByRole('button', { name: 'Cancel', exact: true }).tap();
				await disconnect.tap();
				await window.getByRole('button', { name: 'Close application', exact: true }).tap();
				await phone.setViewportSize(portrait);
			}
		});

		await t.test(
			'permanently trusted RDP certificates survive plugin reload and prompt after rotation',
			async () => {
				await page.bringToFront();
				if (!(await desktop.isVisible())) await launcher.click();
				await chooseMode(desktop, 'Guacd');
				await connectionCard(desktop, 'RDP fixture').click();
				await expect(certificate.getByRole('button', { name: 'Always trust' })).toBeVisible();
				await certificate.getByRole('button', { name: 'Always trust' }).click();
				await waitForPixels(canvas);
				await pinVisibleToolbar(page, desktop);
				await button('Disconnect').click();
				await reload(host, desktopId);
				const result = DesktopSessionResponseSchema.parse(
					await host.json(base + '/sessions', { connectionId: rdp.id, mode: 'native', display }),
				).result;
				assert.equal(result.kind, 'native');
				assert.equal(result.username, 'desktop');

				await docker(
					'exec',
					server,
					'sh',
					'-c',
					'openssl req -x509 -nodes -newkey rsa:2048 -days 1 -subj /CN=rotated-rdp-fixture -keyout /tmp/rdp-key.pem -out /tmp/rdp-cert.pem >/dev/null 2>&1 && cat /tmp/rdp-key.pem > /etc/xrdp/key.pem && cat /tmp/rdp-cert.pem > /etc/xrdp/cert.pem',
				);
				const rotated = DesktopSessionResponseSchema.parse(
					await host.json(base + '/sessions', { connectionId: rdp.id, mode: 'guacamole', display }),
				).result;
				assert.equal(rotated.kind, 'certificate');
				assert.notEqual(rotated.fingerprint, checked.fingerprint);
				assert.equal(rotated.previousFingerprint, checked.fingerprint);
			},
		);

		await t.test('gateway transport closure clears both an active display and a pending connection', async () => {
			await page.bringToFront();
			if (!(await desktop.isVisible())) await launcher.click();
			await chooseMode(desktop, 'Guacd');
			await connectionCard(desktop, 'VNC fixture').click();
			await waitForPixels(canvas);
			await pinVisibleToolbar(page, desktop);
			await button('Disconnect').click();
			await expect(connectionCard(desktop, 'VNC fixture')).toBeEnabled();
			await expect(page.locator('[data-ui="toast"][data-tone="error"]')).toHaveCount(0);
			await expect.poll(() => closed).toBe(opened);

			await connectionCard(desktop, 'VNC fixture').click();
			await waitForPixels(canvas);
			await docker('kill', gatewayServer);
			await expect.poll(() => closed).toBe(opened);
			await expect(canvas).toHaveCount(0, { timeout: 6000 });
			await expect(connectionCard(desktop, 'VNC fixture')).toBeEnabled();

			await connectionCard(desktop, 'VNC fixture').click();
			await dismissNotice(page, 'The desktop connection failed.', 12_000);
			await expect(connectionCard(desktop, 'VNC fixture')).toBeEnabled();
		});
	},
);
