import assert from 'node:assert/strict';
import test from 'node:test';
import { ref, shallowRef } from 'vue';
import { inlineCredentialInput } from '../../../shared/browser/connections/inline-credential.ts';
import { ConnectionInputSchema, ConnectionSchema } from '../src/shared/connection-types.ts';
import { acceptsCredential, useCredentialSelection } from '../src/browser/credential-selection.ts';

const first = { id: 'a', username: 'alex', type: 'password' };
const second = { id: 'b', username: 'alex', type: 'privateKey' };
const third = { id: 'c', username: 'casey', type: 'password' };

test('a pasted username must match exactly one entry in a loaded catalog', () => {
	const loaded = ref(false);
	const items = shallowRef([first]);
	const selection = useCredentialSelection(shallowRef({ loaded, items }), ref('ssh'));
	selection.addressUsername.value = 'alex';
	assert.equal(selection.credentialId.value, undefined);
	assert.equal(selection.credentialMode.value, 'select');
	loaded.value = true;
	assert.equal(selection.credentialId.value, first.id);
	for (const entries of [
		[first, second],
		[second, first],
	]) {
		items.value = entries;
		assert.equal(selection.credentialId.value, undefined);
		assert.equal(selection.credentialMode.value, 'select');
	}
	items.value = [first, third];
	selection.addressUsername.value = 'casey';
	assert.equal(selection.credentialId.value, third.id);
	selection.addressUsername.value = undefined;
	assert.equal(selection.credentialId.value, undefined);
	selection.addressUsername.value = 'unknown';
	assert.equal(selection.credentialMode.value, 'create');
	selection.chosenMode.value = 'create';
	selection.addressUsername.value = 'alex';
	assert.equal(selection.credentialMode.value, 'create');
});

test('saved and explicit choices survive pastes and concurrent catalog additions, including explicit none', () => {
	for (const savedId of [undefined, second.id]) {
		const items = shallowRef([first, second]);
		const selection = useCredentialSelection(shallowRef({ loaded: ref(true), items }), ref('ssh'), savedId);
		if (!savedId) selection.credentialId.value = first.id;
		items.value = [first, second, third];
		selection.addressUsername.value = 'casey';
		assert.equal(selection.credentialId.value, savedId ?? first.id);
		selection.credentialId.value = 'none';
		selection.addressUsername.value = undefined;
		items.value = [...items.value, { id: 'd', username: 'other' }];
		selection.addressUsername.value = 'casey';
		assert.equal(selection.credentialId.value, 'none');
		assert.equal(selection.credentialMode.value, 'select');
	}
});

test('refresh or concurrent additions never infer a picker selection, even after loading', () => {
	for (const loadedBefore of [true, false]) {
		for (const additions of [[third], [second, third], [second]]) {
			const items = shallowRef([first]);
			const loaded = ref(loadedBefore);
			const selection = useCredentialSelection(shallowRef({ loaded, items }), ref('ssh'));
			loaded.value = true;
			items.value = [first, ...additions];
			assert.equal(selection.credentialId.value, undefined);
			selection.credentialId.value = additions.at(-1).id;
			assert.equal(selection.credentialId.value, additions.at(-1).id);
		}
	}
});

test('pasted names require a choice only when ambiguous and retain the exact chosen ID', () => {
	const items = shallowRef([first]);
	const selection = useCredentialSelection(shallowRef({ loaded: ref(true), items }), ref('ssh'));
	selection.addressUsername.value = 'alex';
	items.value = [first, third];
	assert.equal(selection.credentialId.value, first.id);
	assert.equal(selection.ambiguous.value, false);
	items.value = [second, first, third];
	assert.equal(selection.ambiguous.value, true);
	assert.equal(selection.credentialId.value, undefined);
	selection.credentialId.value = second.id;
	items.value = [first, third, second];
	assert.equal(selection.credentialId.value, second.id);
	assert.equal(selection.ambiguous.value, false);
	selection.credentialId.value = 'none';
	assert.equal(selection.ambiguous.value, false);
	assert.equal(selection.credentialId.value, 'none');
});

test('an unlinked saved connection remains unlinked when a pasted username has a unique match', () => {
	const api = shallowRef({ loaded: ref(true), items: shallowRef([first]) });
	for (const initial of [undefined, null]) {
		const selection = useCredentialSelection(api, ref('ssh'), initial);
		assert.equal(selection.credentialId.value, initial === null ? 'none' : undefined);
		selection.addressUsername.value = first.username;
		assert.equal(selection.credentialId.value, initial === null ? 'none' : first.id);
		selection.credentialId.value = 'none';
		api.value.items.value = [third];
		selection.addressUsername.value = third.username;
		assert.equal(selection.credentialId.value, 'none');
	}
});

test('switching protocols filters manual and automatic credential choices before saving', () => {
	const protocol = ref('ssh');
	const api = shallowRef({ loaded: ref(true), items: shallowRef([first, second]) });
	const auto = useCredentialSelection(api, protocol);
	const manual = useCredentialSelection(api, protocol, second.id);
	auto.addressUsername.value = first.username;
	assert.equal(auto.credentialId.value, undefined);
	assert.equal(manual.credentialId.value, second.id);
	for (const type of ['rdp', 'vnc']) {
		protocol.value = type;
		assert.deepEqual(auto.catalog.value, [first]);
		assert.equal(auto.credentialId.value, first.id);
		assert.equal(manual.credentialId.value, undefined);
		assert.equal(auto.canInlineCreate.value, type === 'rdp');
		assert.equal(acceptsCredential(type, 'privateKey'), false);
	}
	protocol.value = 'ssh';
	assert.equal(manual.credentialId.value, second.id);
	assert.equal(acceptsCredential('proxy', 'privateKey'), false);
	assert.equal(acceptsCredential('proxy', 'password'), true);
	api.value = undefined;
	assert.equal(auto.credentialId.value, undefined);
	assert.equal(auto.canInlineCreate.value, false);
});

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

test('only connection inputs supply optional defaults, catalog entries must include saved fields', () => {
	const input = ConnectionInputSchema.parse({ type: 'vnc', name: 'host', host: 'host', port: 5900 });
	assert.equal(input.credentialId, null);
	const saved = { ...input, id: crypto.randomUUID(), createdAt: 0, updatedAt: 0 };
	assert.deepEqual(ConnectionSchema.parse(saved), saved);
	for (const field of ['credentialId', 'username', 'domain', 'notes', 'tags']) {
		const partial = { ...saved };
		delete partial[field];
		assert.equal(ConnectionSchema.safeParse(partial).success, false, field);
	}
});

test('profile and proxy input separate ports from hosts without rejecting IPv6 or breaking catalog reads', () => {
	const profile = { type: 'ssh', name: 'host', port: 22, host: 'server.test' };
	for (const host of ['server.test:65536', 'server.test:22', 'server.test:', '[::1]:0', '::1]', '[server]']) {
		assert.equal(ConnectionInputSchema.safeParse({ ...profile, host }).success, false, host);
		const route = { kind: 'proxy', protocol: 'socks5', host, port: 1080 };
		assert.equal(ConnectionInputSchema.safeParse({ ...profile, route }).success, false, host);
	}
	for (const host of ['server.test', '::1', '[::1]', '2001:db8::1', 'fe80::1%eth0']) {
		assert.equal(ConnectionInputSchema.safeParse({ ...profile, host }).success, true, host);
	}
	// Users must still be able to open the catalog and correct previously saved values.
	const saved = { ...ConnectionInputSchema.parse(profile), id: crypto.randomUUID(), createdAt: 0, updatedAt: 0 };
	assert.equal(ConnectionSchema.safeParse({ ...saved, host: 'server.test:65536' }).success, true);
});
