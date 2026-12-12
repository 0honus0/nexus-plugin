import assert from 'node:assert/strict';
import test from 'node:test';
import { ref, shallowRef } from 'vue';
import { singleAddedCredential, useCredentialSelection } from '../src/browser/credential-selection.ts';

const first = { id: 'a', username: 'alex', type: 'password' };
const second = { id: 'b', username: 'alex', type: 'privateKey' };
const third = { id: 'c', username: 'casey', type: 'password' };

test('a pasted username must match exactly one entry in a loaded catalog', () => {
	const loaded = ref(false);
	const items = shallowRef([first]);
	const selection = useCredentialSelection(shallowRef({ loaded, items }), ref(true));
	selection.addressUsername.value = 'alex';
	assert.equal(selection.credentialId.value, 'none');
	assert.equal(selection.credentialMode.value, 'select');
	loaded.value = true;
	assert.equal(selection.credentialId.value, first.id);
	for (const entries of [
		[first, second],
		[second, first],
	]) {
		items.value = entries;
		assert.equal(selection.credentialId.value, 'none');
		assert.equal(selection.credentialMode.value, 'select');
	}
	items.value = [first, third];
	selection.addressUsername.value = 'casey';
	assert.equal(selection.credentialId.value, third.id);
	selection.addressUsername.value = undefined;
	assert.equal(selection.credentialId.value, 'none');
	selection.addressUsername.value = 'unknown';
	assert.equal(selection.credentialMode.value, 'create');
	selection.chosenMode.value = 'create';
	selection.addressUsername.value = 'alex';
	assert.equal(selection.credentialMode.value, 'create');
});

test('saved and explicit choices survive pastes and manager additions, including explicit none', () => {
	for (const savedId of [undefined, second.id]) {
		const items = shallowRef([first, second]);
		const selection = useCredentialSelection(shallowRef({ loaded: ref(true), items }), ref(true), savedId);
		if (!savedId) selection.credentialId.value = first.id;
		let before = selection.catalog.value;
		items.value = [first, second, third];
		selection.managerAddition.value = singleAddedCredential(before, selection.catalog.value);
		selection.addressUsername.value = 'casey';
		assert.equal(selection.credentialId.value, savedId ?? first.id);
		selection.credentialId.value = 'none';
		selection.addressUsername.value = undefined;
		before = selection.catalog.value;
		items.value = [...items.value, { id: 'd', username: 'other' }];
		selection.managerAddition.value = singleAddedCredential(before, selection.catalog.value);
		selection.addressUsername.value = 'casey';
		assert.equal(selection.credentialId.value, 'none');
		assert.equal(selection.credentialMode.value, 'select');
	}
});

test('returning from management requires a loaded snapshot and one unambiguous addition', () => {
	for (const [loadedBefore, additions, expected] of [
		[false, [third], 'none'],
		[true, [second, third], 'none'],
		[true, [second], 'none'],
		[true, [third], third.id],
	]) {
		const items = shallowRef([first]);
		const loaded = ref(loadedBefore);
		const selection = useCredentialSelection(shallowRef({ loaded, items }), ref(true));
		const before = selection.catalog.value;
		loaded.value = true;
		items.value = [first, ...additions];
		selection.managerAddition.value = singleAddedCredential(before, selection.catalog.value);
		assert.equal(selection.credentialId.value, expected);
	}
});

test('a manager addition never overrides the username in the pasted address', () => {
	const items = shallowRef([first]);
	const selection = useCredentialSelection(shallowRef({ loaded: ref(true), items }), ref(true));
	selection.addressUsername.value = 'alex';
	const before = selection.catalog.value;
	items.value = [first, third];
	selection.managerAddition.value = singleAddedCredential(before, selection.catalog.value);
	assert.equal(selection.credentialId.value, first.id);
});
