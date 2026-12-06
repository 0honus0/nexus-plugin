import type { UiThemeMode, UiThemeTokens } from 'nexus-terminal/browser/ui';
import { colorFields, defaultProfiles, modes, radiusFields, type ThemeProfiles } from './theme-preferences.js';

function property(mode: UiThemeMode, name: string): string {
	return `--nexus-theme-${mode}-${name}`;
}

function primaryText(color: string): '#000' | '#fff' {
	function linearChannel(start: number): number {
		const channel = Number.parseInt(color.slice(start, start + 2), 16) / 255;
		return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	}

	const luminance = 0.2126 * linearChannel(1) + 0.7152 * linearChannel(3) + 0.0722 * linearChannel(5);
	return luminance > Math.sqrt(0.05 * 1.05) - 0.05 ? '#000' : '#fff';
}

export function profileStyles(profiles: ThemeProfiles): string {
	const declarations = modes.flatMap((mode) => {
		const { colors, radii } = profiles[mode];
		const text = primaryText(colors.primary);
		return [
			...colorFields.map((field) => `${property(mode, field)}: ${colors[field]};`),
			...radiusFields.map((field) => `${property(mode, field)}: ${radii[field]}px;`),
			`${property(mode, 'primary-text')}: ${text};`,
			`${property(mode, 'hover-mix')}: ${text === '#000' ? '#fff' : '#000'};`,
		];
	});
	return `:root { ${declarations.join(' ')} }`;
}

export function themeTokens(mode: UiThemeMode): UiThemeTokens {
	const { colors, radii } = defaultProfiles[mode];
	const desktop = `var(${property(mode, 'desktop')}, ${colors.desktop})`;
	const glow = `color-mix(in srgb, ${desktop} 86%, var(--ui-primary))`;
	const shade = `color-mix(in srgb, ${desktop} 65%, var(--ui-background))`;
	const cards = `var(${property(mode, 'cards')}, ${radii.cards}px)`;
	return {
		'--ui-primary': `var(${property(mode, 'primary')}, ${colors.primary})`,
		'--ui-primary-hover': `color-mix(in srgb, var(--ui-primary) 87%, var(${property(mode, 'hover-mix')}, var(--ui-surface)))`,
		'--ui-primary-text': `var(${property(mode, 'primary-text')}, ${primaryText(colors.primary)})`,
		'--ui-background': `var(${property(mode, 'background')}, ${colors.background})`,
		'--ui-surface': `var(${property(mode, 'surface')}, ${colors.surface})`,
		'--ui-text': `var(${property(mode, 'text')}, ${colors.text})`,
		'--ui-muted': `var(${property(mode, 'muted')}, ${colors.muted})`,
		'--ui-border': `var(${property(mode, 'border')}, ${colors.border})`,
		'--ui-window-header': `var(${property(mode, 'titlebar')}, ${colors.titlebar})`,
		'--ui-control-radius': `var(${property(mode, 'controls')}, ${radii.controls}px)`,
		'--ui-card-radius': cards,
		'--ui-section-radius': cards,
		'--ui-window-radius': `var(${property(mode, 'windows')}, ${radii.windows}px)`,
		'--ui-dialog-radius': `var(${property(mode, 'dialogs')}, ${radii.dialogs}px)`,
		'--ui-dialog-overlay': '#0e121680',
		'--ui-tooltip-background': 'color-mix(in srgb, var(--ui-surface) 88%, var(--ui-text))',
		'--ui-tooltip-border': 'color-mix(in srgb, var(--ui-border) 83%, var(--ui-text))',
		'--ui-tooltip-text': 'var(--ui-text)',
		'--ui-focus-ring': '0 0 0 3px color-mix(in srgb, var(--ui-primary) 18%, transparent)',
		'--ui-wallpaper-silk': `radial-gradient(ellipse 78% 64% at 12% 12%, ${glow}, transparent 72%), linear-gradient(156deg, ${desktop}, var(--ui-background))`,
		'--ui-wallpaper-grid': `radial-gradient(circle, color-mix(in srgb, var(--ui-text) 18%, transparent) 1px, transparent 1px) 0 0 / 24px 24px, radial-gradient(ellipse at 50% 0%, ${glow}, var(--ui-background) 76%)`,
		'--ui-wallpaper-dunes': `radial-gradient(ellipse 94% 75% at 100% 128%, ${shade} 60%, transparent 60.5%), radial-gradient(ellipse 99% 74% at 12% 121%, ${desktop} 69%, transparent 69.5%), linear-gradient(155deg, ${glow}, var(--ui-background) 72%)`,
		'--ui-wallpaper-minimal': `linear-gradient(160deg, ${desktop}, var(--ui-background) 72%)`,
	};
}
