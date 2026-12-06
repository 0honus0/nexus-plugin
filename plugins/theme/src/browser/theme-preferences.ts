import type { UiThemeMode } from 'nexus-terminal/browser/ui';
import { z } from 'zod';

export const modes = ['light', 'dark'] as const satisfies readonly UiThemeMode[];

export const colorFields = [
	'primary',
	'desktop',
	'background',
	'surface',
	'titlebar',
	'text',
	'muted',
	'border',
] as const;

export const radiusFields = ['controls', 'cards', 'windows', 'dialogs'] as const;

export const minRadius = 0;

export const maxRadius = 32;

export const ThemeColorSchema = z.string().regex(/^#[\da-f]{6}$/iu);

const ThemeProfileSchema = z.object({
	colors: z.record(z.enum(colorFields), ThemeColorSchema),
	radii: z.record(z.enum(radiusFields), z.int().min(minRadius).max(maxRadius)),
});

export type ThemeProfile = z.infer<typeof ThemeProfileSchema>;

export type ThemeProfiles = Record<UiThemeMode, ThemeProfile>;

export const defaultProfiles: ThemeProfiles = {
	light: {
		colors: {
			primary: '#3e6587',
			desktop: '#e0e8ef',
			background: '#e9edf1',
			surface: '#f7f9fb',
			titlebar: '#e5ebf0',
			text: '#202932',
			muted: '#54636e',
			border: '#c0cbd4',
		},
		radii: { controls: 9, cards: 16, windows: 20, dialogs: 24 },
	},
	dark: {
		colors: {
			primary: '#9ebbd4',
			desktop: '#242d34',
			background: '#17191b',
			surface: '#222629',
			titlebar: '#272d32',
			text: '#ecf0f2',
			muted: '#acb6bf',
			border: '#41474d',
		},
		radii: { controls: 9, cards: 16, windows: 20, dialogs: 24 },
	},
};

const ThemeProfilesSchema = z.object({
	light: ThemeProfileSchema.catch(defaultProfiles.light),
	dark: ThemeProfileSchema.catch(defaultProfiles.dark),
});

export function readProfiles(raw: string): ThemeProfiles {
	try {
		const parsed = ThemeProfilesSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : defaultProfiles;
	} catch {
		return defaultProfiles;
	}
}
