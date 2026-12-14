import assert from 'node:assert/strict';
import test from 'node:test';
import { CredentialsClient } from '../src/browser/credentials-client-api.ts';

const credential = { id: crypto.randomUUID(), name: 'key', username: 'guest', type: 'privateKey' };

test('credential public records omit private bookkeeping', async () => {
	const owner = new AbortController();
	const client = new CredentialsClient({
		signal: owner.signal,
		app: {
			state: { subscribe() {} },
			http: {
				async json(path, schema) {
					return schema.parse({
						revision: 2,
						items: [{ ...credential, createdAt: 10, updatedAt: 11, hasPassphrase: true }],
					});
				},
			},
		},
	});
	await client.service.refresh();
	assert.deepEqual(client.service.items.value, [credential]);
	assert.equal('remove' in client.service, false);
	assert.equal(client.items.value[0].hasPassphrase, true);
});
