import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultProfiles, readProfiles } from '../src/browser/theme-preferences.js';
import { profileStyles, themeTokens } from '../src/browser/theme-styles.js';

test('only the invalid mode falls back when loading a saved palette', () => {
	const light = {
		colors: { ...defaultProfiles.light.colors, primary: '#ABCDEF' },
		radii: { ...defaultProfiles.light.radii, cards: 0, dialogs: 32 },
	};
	const dark = { ...defaultProfiles.dark, radii: { ...defaultProfiles.dark.radii, dialogs: 33 } };
	assert.deepEqual(readProfiles(JSON.stringify({ light, dark })), { light, dark: defaultProfiles.dark });
	assert.deepEqual(readProfiles(JSON.stringify({ light })), { light, dark: defaultProfiles.dark });
	assert.deepEqual(readProfiles('{broken'), defaultProfiles);
});

test('each palette publishes contrasting text and its own radii through the host tokens', () => {
	const profiles = structuredClone(defaultProfiles);
	profiles.light.colors.primary = '#000000';
	profiles.light.radii.cards = 0;
	profiles.dark.colors.primary = '#ffffff';
	profiles.dark.radii.cards = 32;
	const css = profileStyles(profiles);
	assert.match(css, /--nexus-theme-light-primary-text: #fff;/u);
	assert.match(css, /--nexus-theme-dark-primary-text: #000;/u);
	assert.match(css, /--nexus-theme-light-cards: 0px;/u);
	assert.match(css, /--nexus-theme-dark-cards: 32px;/u);
	for (const mode of ['light', 'dark'] as const) {
		const tokens = themeTokens(mode);
		assert.match(tokens['--ui-card-radius']!, new RegExp(`--nexus-theme-${mode}-cards`, 'u'));
		assert.equal(tokens['--ui-section-radius'], tokens['--ui-card-radius']);
		assert.match(tokens['--ui-primary-text']!, new RegExp(`--nexus-theme-${mode}-primary-text`, 'u'));
	}
});
