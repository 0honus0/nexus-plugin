import assert from 'node:assert/strict';
import test from 'node:test';
import { inlineCredentialInput } from '../src/browser/inline-credential.ts';
test('inline credential payload includes only the selected method', () => {
	const draft = { name: '', username: ' user ', password: ' secret ', privateKey: 'key', passphrase: 'phrase' };
	const common = { name: 'user@host', username: 'user' };
	const prefix = 'a'.repeat(119);
	assert.equal(inlineCredentialInput('password', draft, prefix + '🔥')?.name, prefix);
	assert.deepEqual(inlineCredentialInput('password', draft, common.name), {
		...common,
		type: 'password',
		password: draft.password,
	});
	assert.deepEqual(inlineCredentialInput('privateKey', draft, common.name), {
		...common,
		type: 'privateKey',
		privateKey: 'key',
		passphrase: 'phrase',
	});
	assert.equal(inlineCredentialInput('password', { ...draft, password: '' }, common.name), undefined);
	assert.equal(inlineCredentialInput('privateKey', { ...draft, username: '' }, common.name), undefined);
});
