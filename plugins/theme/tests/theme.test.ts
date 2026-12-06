import { test } from 'node:test';
import { expect, type Locator, type Page } from '@playwright/test';
import { startBrowser } from '../../test/tests/browser-session.js';
import { pluginFixture, setEnabled, startHost } from '../../test/tests/host.js';
import manifest from '../package.json' with { type: 'json' };

const preferences = '/api/plugins/' + encodeURIComponent('@nexus-terminal/settings') + '/preferences';

async function select(page: Page, trigger: Locator, option: string): Promise<void> {
	await trigger.click();
	await page.getByRole('option', { name: option, exact: true }).click();
}

test(
	'custom light and dark themes update the real host, persist and revert when disabled',
	{ timeout: 75_000 },
	async () => {
		await using resources = new AsyncDisposableStack();
		const host = await startHost(resources, manifest.name, [
			pluginFixture(new URL('../', import.meta.url), manifest.name),
		]);
		const { page, origin } = await startBrowser(resources, host.origin, {
			colorScheme: 'dark',
			locale: 'en-US',
			reducedMotion: 'reduce',
			viewport: { width: 1240, height: 800 },
		});
		page.setDefaultTimeout(5000);
		await page.goto(origin);
		await page.getByRole('textbox', { name: 'Username' }).fill('owner');
		await page.locator('input[type=password]').fill('sdk-fixture-password');
		await page.getByRole('button', { name: 'Sign in', exact: true }).click();

		const html = page.locator('html');
		const desktop = page.locator('.desktop-shell');
		const settingsLauncher = page.getByRole('button', { name: 'Settings', exact: true });
		const settings = page.getByRole('region', { name: 'Settings', exact: true });
		const source = settings.getByRole('combobox', { name: 'Theme source' });
		await settingsLauncher.click();
		await expect(html).toHaveCSS('--ui-background', '#18161f');
		await settings.getByRole('button', { name: 'Dot Matrix', exact: true }).click();
		await select(page, source, 'Custom Dark');
		await expect(html).toHaveCSS('--ui-background', '#17191b');
		await expect(html).toHaveAttribute('data-ui-wallpaper', 'grid');
		await expect(desktop).toHaveCSS('background-size', '24px 24px, auto');
		await settings.getByRole('button', { name: 'Close application', exact: true }).click();
		await expect(settings).toHaveCount(0);

		const themeLauncher = page.getByRole('button', { name: 'Theme', exact: true });
		const editor = page.getByRole('region', { name: 'Theme', exact: true });
		const profile = editor.getByRole('combobox', { name: 'Theme to edit' });
		const accent = editor.getByRole('textbox', { name: 'Accent', exact: true });
		const background = editor.getByRole('textbox', { name: 'Background', exact: true });
		const titlebar = editor.locator('.application-window__titlebar');
		await themeLauncher.click();
		await expect(accent).toHaveValue('#9ebbd4');
		await accent.fill('#12');
		await expect(accent).toHaveAttribute('aria-invalid', 'true');
		await expect(html).toHaveCSS('--ui-primary', '#9ebbd4');
		await accent.fill('#83c4aa');
		await expect(html).toHaveCSS('--ui-primary', '#83c4aa');
		await expect(html).toHaveCSS('--ui-primary-text', '#000');
		const wallpaper = await desktop.evaluate((element) => getComputedStyle(element).backgroundImage);
		await editor.getByLabel('Pick Desktop tint', { exact: true }).fill('#274039');
		await expect(desktop).not.toHaveCSS('background-image', wallpaper);
		await editor.getByRole('textbox', { name: 'Window title bar', exact: true }).fill('#283c36');
		await expect(titlebar).toHaveCSS('background-color', 'rgb(40, 60, 54)');
		await titlebar.getByRole('button', { name: 'Minimize', exact: true }).hover();
		await expect(page.getByRole('tooltip')).toHaveCSS('color', 'rgb(236, 240, 242)');

		await editor.getByRole('slider', { name: 'Controls', exact: true }).press('ArrowRight');
		await expect(profile).toHaveCSS('border-radius', '10px');
		await editor.getByRole('slider', { name: 'Windows', exact: true }).press('ArrowRight');
		await expect(editor).toHaveCSS('border-radius', '21px');
		await editor.getByRole('slider', { name: 'Dialogs', exact: true }).press('ArrowRight');

		await select(page, profile, 'Light');
		await background.fill('#e6eee9');
		await expect(html).toHaveCSS('--ui-background', '#17191b');
		await editor.getByRole('button', { name: 'Close application', exact: true }).click();
		await settingsLauncher.click();
		await select(page, source, 'Custom Light');
		await expect(html).toHaveCSS('color-scheme', 'light');
		await expect(html).toHaveCSS('--ui-background', '#e6eee9');
		await select(page, source, 'Custom Dark');
		await expect(html).toHaveCSS('color-scheme', 'dark');
		await expect(html).toHaveAttribute('data-ui-motion', 'reduced');
		await expect
			.poll(() => host.json(preferences))
			.toMatchObject({
				preferences: { themeId: JSON.stringify([manifest.name, 'dark']), wallpaper: 'grid' },
			});

		await settings.getByRole('button', { name: 'Close application', exact: true }).click();
		await expect(settings).toHaveCount(0);
		await desktop.locator('.dock-reveal').evaluate((button: HTMLElement) => button.click());
		const dock = desktop.locator('#desktop-dock');
		await dock.getByRole('button', { name: 'Edit desktop', exact: true }).click();
		await dock.getByRole('button', { name: 'Add tile', exact: true }).click();
		const dialog = page.getByRole('dialog', { name: 'Add tile', exact: true });
		await expect(dialog).toHaveCSS('border-radius', '25px');
		await dialog.getByRole('button', { name: 'Close application', exact: true }).click();
		await expect(dialog).toHaveCount(0);

		await page.reload();
		await expect(html).toHaveCSS('--ui-primary', '#83c4aa');
		await expect(html).toHaveCSS('--ui-window-radius', '21px');
		await page.setViewportSize({ width: 320, height: 780 });
		await expect(desktop).toHaveAttribute('data-profile', 'compact');
		await expect(desktop).toHaveCSS('background-size', '24px 24px, auto');
		await themeLauncher.click();
		await expect(accent).toHaveValue('#83c4aa');
		await expect.poll(() => accent.evaluate((input) => input.scrollWidth <= input.clientWidth)).toBe(true);
		await expect(editor).toHaveCSS('border-radius', '0px');
		await editor.getByRole('button', { name: 'Close application', exact: true }).click();
		await settingsLauncher.click();
		await expect(source).toHaveText('Custom Dark');

		await setEnabled(host, manifest.name, false);
		await expect(html).toHaveCSS('--ui-background', '#18161f');
		await expect(html).toHaveCSS('--nexus-theme-dark-primary', '');
		await expect(source).toHaveText('Theme unavailable');
		await expect(html).toHaveAttribute('data-ui-wallpaper', 'grid');
		await setEnabled(host, manifest.name, true);
		await expect(html).toHaveCSS('--ui-primary', '#83c4aa');
		await expect(source).toHaveText('Custom Dark');

		await settings.getByRole('button', { name: 'Close application', exact: true }).click();
		await themeLauncher.click();
		await editor.getByRole('button', { name: 'Restore defaults', exact: true }).click();
		await expect(html).toHaveCSS('--ui-primary', '#9ebbd4');
		await expect(accent).toHaveValue('#9ebbd4');
		await select(page, profile, 'Light');
		await expect(background).toHaveValue('#e6eee9');
	},
);
