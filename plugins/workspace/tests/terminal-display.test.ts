import { expect, it } from 'vitest';
import { TerminalDisplaySchema } from '../src/shared/workspace-terminal-types';
import { WorkspacePreferencesSchema, createDefaultWorkspacePreferences } from '../src/shared/workspace-catalog-types';
import { terminalDisplayStyle } from '../src/browser/appearance/terminal-display';

it('creates independent terminal display defaults', () => {
	const preferences = createDefaultWorkspacePreferences();
	expect(preferences.display.fontFamily).toBe('Consolas, "Courier New", monospace, "Microsoft YaHei", "微软雅黑"');
	expect(preferences.display.fontSizes).toEqual({ compact: 14, wide: 14 });
	expect(preferences.display.stroke.enabled).toBe(false);
	expect(preferences.display.shadow.enabled).toBe(false);
	preferences.display.fontSizes.compact = 20;
	expect(createDefaultWorkspacePreferences().display.fontSizes.compact).toBe(14);
	expect(WorkspacePreferencesSchema.safeParse({ theme: null }).success).toBe(false);
});

it('rejects incomplete width profiles, invalid dimensions and non-color CSS', () => {
	const preferences = createDefaultWorkspacePreferences();
	expect(WorkspacePreferencesSchema.safeParse({ ...preferences, display: {} }).success).toBe(false);
	for (const patch of [
		{ fontFamily: ' ' },
		{ fontSizes: { compact: 13 } },
		{ fontSizes: { wide: 13 } },
		{ fontSizes: { compact: 12, medium: 15, wide: 16 } },
		{ fontSizes: { compact: 7, wide: 41 } },
		{ stroke: { enabled: false, width: 0.5 } },
		{ stroke: { ...preferences.display.stroke, width: -1 } },
		{ shadow: { ...preferences.display.shadow, blur: 21 } },
		{ shadow: { ...preferences.display.shadow, color: 'var(--ui-text)' } },
	])
		expect(TerminalDisplaySchema.safeParse({ ...preferences.display, ...patch }).success).toBe(false);
});

it('disables effects without discarding their saved values', () => {
	const display = TerminalDisplaySchema.parse({
		...createDefaultWorkspacePreferences().display,
		stroke: { enabled: true, width: 0.4, color: '#123456' },
		shadow: { enabled: true, offsetX: -2, offsetY: 3, blur: 4, color: '#654321' },
	});
	expect(terminalDisplayStyle(display)).toEqual({
		'--workspace-terminal-stroke-width': '0.4px',
		'--workspace-terminal-stroke-color': '#123456',
		'--workspace-terminal-shadow': '-2px 3px 4px #654321',
	});
	display.stroke.enabled = false;
	display.shadow.enabled = false;
	expect(terminalDisplayStyle(display)).toMatchObject({
		'--workspace-terminal-stroke-width': '0px',
		'--workspace-terminal-shadow': 'none',
	});
	expect(display.stroke.width).toBe(0.4);
	expect(display.shadow.blur).toBe(4);
});
