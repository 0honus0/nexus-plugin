import assert from 'node:assert/strict';
import test from 'node:test';
import { CredentialsClient } from '../src/browser/credentials-client-api.ts';

test('a credential update replaces its catalog row without moving it to the end', async () => {
	const signal = new AbortController().signal;
	const entries = ['A', 'B'].map((name) => ({ id: crypto.randomUUID(), name, type: 'password', username: 'one' }));
	const client = new CredentialsClient({
		signal,
		app: {
			state: { subscribe() {} },
			log: { report() {} },
			tasks: { run: (fn) => fn(signal) },
			http: {
				async json(path, _schema, options) {
					if (path === '/credentials') return { items: entries, revision: 1 };
					assert.equal(path, '/credentials/' + entries[0].id);
					assert.equal(options.method, 'PATCH');
					return { ...entries[0], ...JSON.parse(options.body).patch };
				},
			},
		},
	});
	await client.refresh();
	for (const username of ['one', 'two']) {
		await client.save({ username }, entries[0].id);
		assert.deepEqual(
			client.items.value.map((item) => item.id),
			entries.map((item) => item.id),
		);
		assert.equal(client.items.value[0].username, username);
	}
});
