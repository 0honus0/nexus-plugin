import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultProfiles, readProfiles } from '../src/browser/theme-preferences.ts';
import { profileStyles } from '../src/browser/theme-styles.ts';

test('saved corner sizes survive the new defaults and previews keep separate palettes', () => {
	const profiles = structuredClone(defaultProfiles);
	profiles.dark.radii.cards = 23;
	profiles.light.radii.dialogs = 27;
	profiles.dark.colors.primary = '#000000';
	profiles.light.colors.primary = '#ffffff';
	const saved = readProfiles(JSON.stringify(profiles));
	assert.deepEqual(saved, profiles);
	const styles = profileStyles(saved);
	assert.match(styles, /--nexus-theme-light-primary-text: #000;/u);
	assert.match(styles, /--nexus-theme-dark-primary-text: #fff;/u);
	assert.match(styles, /--nexus-theme-dark-cards: 23px;/u);
	assert.match(styles, /--nexus-theme-light-dialogs: 27px;/u);
});

test('one invalid profile falls back independently to the current theme defaults', () => {
	const profiles = structuredClone(defaultProfiles);
	profiles.dark.colors.text = 'invalid';
	profiles.light.colors.text = '#181818';
	const result = readProfiles(JSON.stringify(profiles));
	assert.deepEqual(result.light, profiles.light);
	assert.deepEqual(result.dark, defaultProfiles.dark);
	assert.equal(result.dark.radii.cards, 14);
	assert.equal(result.dark.radii.dialogs, 18);
});
