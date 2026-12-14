import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, shallowRef } from 'vue';
import { credentialLabels } from '../../../shared/browser/credentials/credential-labels.ts';
import { useCredentialPicker } from '../src/browser/use-credential-picker.ts';

const first = { id: 'a', name: 'Example', username: 'Alice', type: 'password' };
const second = { ...first, id: 'b' };
const key = { ...first, id: 'c', type: 'privateKey' };

function mountPicker(types = ['password']) {
	const scope = effectScope();
	const view = new AbortController();
	const lifetime = new AbortController();
	const operation = new AbortController();
	const results = [];
	const items = shallowRef([first, second, key]);
	const picker = scope.run(() =>
		useCredentialPicker(
			{ view, signal: operation.signal, types, currentId: first.id },
			items,
			lifetime.signal,
			(item) => results.push(item),
		),
	);
	return { scope, view, lifetime, operation, results, items, picker };
}

test('duplicate names require an explicit choice and incompatible types cannot finish a picker', () => {
	const { scope, results, items, picker } = mountPicker();
	picker.query.value = '  ALICE  ';
	assert.deepEqual(picker.candidates.value, [first, second]);
	picker.finish(key);
	items.value = [{ ...first, id: 'unrelated' }, ...items.value];
	assert.deepEqual(results, []);
	picker.finish(second);
	picker.finish(first);
	assert.deepEqual(results, [second]);
	assert.ok(picker.signal.aborted);
	scope.stop();
});

test('a successful creation returns its own summary before any catalog refresh', () => {
	const { scope, results, items, picker } = mountPicker(['password', 'privateKey']);
	picker.query.value = 'not found';
	assert.deepEqual(picker.candidates.value, []);
	const created = { ...key, id: 'new' };
	items.value = [...items.value, { ...created, id: 'unrelated' }];
	picker.finish(created);
	picker.finish();
	assert.deepEqual(results, [created]);
	scope.stop();
});

test('cancel, unmount and owner abort prevent late completion without affecting a second picker', () => {
	for (const reason of ['cancel', 'scope', 'view', 'operation', 'lifetime']) {
		const current = mountPicker();
		const other = mountPicker();
		if (reason === 'cancel') current.picker.finish();
		else if (reason === 'scope') current.scope.stop();
		else current[reason].abort();
		current.picker.finish(second);
		assert.deepEqual(current.results, reason === 'scope' ? [] : [undefined]);
		assert.equal(current.picker.open.value, false);
		assert.ok(current.picker.signal.aborted);
		assert.equal(other.picker.open.value, true);
		other.picker.finish(first);
		assert.deepEqual(other.results, [first]);
		current.scope.stop();
		other.scope.stop();
	}
});

test('labels disambiguate identical summaries without adding IDs to other methods', () => {
	const labels = credentialLabels([first, second, key]);
	assert.notEqual(labels.get(first.id), labels.get(second.id));
	assert.equal(labels.has(key.id), false);
	const collision = credentialLabels([
		{ ...first, id: 'a12345678' },
		{ ...first, id: 'b12345678' },
	]);
	assert.equal(collision.get('b12345678'), 'Example · b12345678');
});
