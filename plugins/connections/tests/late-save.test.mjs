import assert from 'node:assert/strict';
import test from 'node:test';
import { ConnectionsClient } from '../src/browser/connections-client-api.ts';

for (const state of ['edited', 'deleted', 'unchanged']) {
	test('a delayed PUT preserves the ' + state + ' row observed in another catalog read', async () => {
		const { signal } = new AbortController();
		const id = crypto.randomUUID();
		const initial = {
			id,
			createdAt: 1,
			updatedAt: 1,
			name: 'initial',
			host: 'example.test',
			type: 'ssh',
			port: 22,
			tags: [],
			credentialId: null,
			username: '',
			domain: '',
			notes: '',
		};
		const saved = { ...initial, name: 'first edit', updatedAt: 2 };
		const newer = { ...initial, name: 'later edit', updatedAt: 3 };
		const sent = Promise.withResolvers();
		const receipt = Promise.withResolvers();
		const reports = [];
		let revision = 1;
		let rows = [initial];
		let offline = false;
		let writes = 0;
		const client = new ConnectionsClient({
			signal,

			use() {},

			app: {
				state: { subscribe() {} },
				log: { report: (event) => reports.push(event.code) },
				tasks: { run: (work) => work(signal) },
				http: {
					async json(path, schema, options) {
						if (path === '/catalog') {
							if (offline) throw new TypeError('offline');
							return schema.parse({ connections: rows, revision, tags: [] });
						}
						assert.equal(path, '/connections/' + id);
						assert.equal(options.method, 'PUT');
						writes++;
						sent.resolve();
						await receipt.promise;
						return schema.parse(saved);
					},
				},
			},
		});
		await client.refresh();
		const { id: _id, createdAt: _created, updatedAt: _updated, ...input } = saved;
		const saving = client.save(input, id, { signal }, signal);
		await sent.promise;
		if (state !== 'unchanged') {
			revision = 3;
			rows = state === 'edited' ? [newer] : [];
		}
		await client.refresh();

		// A failed follow-up read must not leave a stale or resurrected row behind.
		offline = true;
		receipt.resolve();
		assert.deepEqual(await saving, saved);
		await assert.rejects(client.refresh(), /offline/);
		assert.equal(writes, 1);
		assert.equal(reports.filter((code) => code === 'CONNECTION_SAVED').length, 1);
		assert.deepEqual(client.catalog.value.connections, state === 'unchanged' ? [saved] : rows);
	});
}
