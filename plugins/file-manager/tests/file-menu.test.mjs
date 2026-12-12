import assert from 'node:assert/strict';
import test from 'node:test';
import { fileMenuContext, fileMenuTargets } from '../src/browser/files/file-menu.ts';

const a = { name: 'a', path: '/dir/a', kind: 'file' };
const b = { name: 'b', path: '/dir/b', kind: 'file' };
const c = { name: 'c', path: '/dir/c', kind: 'directory' };
const parent = { name: '..', path: '/', kind: 'directory' };

test('explicit and desktop multi-selection keep the selected rows on any file menu', () => {
	for (const multiSelect of [false, true]) {
		for (const row of [a, b, c]) {
			const selected = [b, a];
			const context = fileMenuContext(row, multiSelect, selected);
			assert.equal(context, 'selection');
			assert.deepEqual(fileMenuTargets(context, selected), { entry: undefined, entries: [b, a] });
		}
	}
});

test('explicit selection never falls back to the pressed directory with one or zero selected files', () => {
	for (const selected of [[a], []]) {
		const context = fileMenuContext(c, true, selected);
		assert.equal(context, 'selection');
		assert.deepEqual(fileMenuTargets(context, selected), { entry: selected[0], entries: selected });
	}
});

test('a refresh can remove selected rows without redirecting the menu to another file', () => {
	const context = fileMenuContext(c, false, [a, b]);
	assert.deepEqual(fileMenuTargets(context, [a]), { entry: a, entries: [a] });
	assert.deepEqual(fileMenuTargets(context, []), { entry: undefined, entries: [] });
});

test('ordinary single selection can switch to the pressed directory', () => {
	for (const selected of [[a], []]) {
		const context = fileMenuContext(c, false, selected);
		assert.equal(context, c);
		assert.deepEqual(fileMenuTargets(context, selected), { entry: c, entries: [c] });
	}
	assert.equal(fileMenuContext(a, false, [a]), 'selection');
});

test('parent navigation and empty space never target the selected files', () => {
	for (const entry of [parent, undefined]) {
		const context = fileMenuContext(entry, true, [a, b]);
		assert.deepEqual(fileMenuTargets(context, [a, b]), { entry, entries: [] });
	}
});
