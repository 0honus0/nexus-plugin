import assert from 'node:assert/strict';
import test from 'node:test';
import { ConnectionsClient } from '../plugins/connections/src/browser/connections-client-api.ts';
import { CredentialsClient } from '../plugins/credentials/src/browser/credentials-client-api.ts';

for (const [Client, path] of [
	[ConnectionsClient, '/connections'],
	[CredentialsClient, '/credentials'],
]) {
	test(Client.name + ' bounds each write without replaying it or canceling the view', async (t) => {
		const owner = new AbortController();
		const view = { signal: owner.signal };
		const deadlines = [];
		const writes = [];
		t.mock.method(AbortSignal, 'timeout', (ms) => {
			assert.equal(ms, 15_000);
			const deadline = new AbortController();
			deadlines.push(deadline);
			return deadline.signal;
		});
		const client = new Client({
			signal: owner.signal,

			use() {},

			app: {
				tasks: {
					run(work, options) {
						assert.equal(options.view, view);
						return work(view.signal);
					},
				},
				log: { report: assert.fail },
				http: {
					async json(url, _schema, { signal, method, body }) {
						writes.push({ url, method, requestId: body && JSON.parse(body).requestId });
						deadlines.at(-1)?.abort(new DOMException('test deadline', 'TimeoutError'));
						signal.throwIfAborted();
						assert.fail('missing write deadline');
					},
				},
			},
		});
		const input = { name: 'example' };

		const check = async (pending) => {
			await assert.rejects(pending, { name: 'TimeoutError' });
			assert.equal(owner.signal.aborted, false);
		};

		await check(client.save(input, undefined, view));
		await check(client.save(input, 'edited', view));
		await check(client.remove('removed', view));
		assert.deepEqual(
			writes.map(({ url }) => url),
			[path, path + '/edited', path + '/removed'],
		);
		if (Client === ConnectionsClient) {
			await check(client.removeTag('old', view));
			await check(client.save(input, undefined, view));
			assert.equal(writes[3].url, '/tags/old');
			assert.ok(writes[0].requestId);
			assert.equal(writes[0].requestId, writes[4].requestId);
		}
		assert.equal(writes.length, Client === ConnectionsClient ? 5 : 3);
		assert.equal(deadlines.length, writes.length);
	});
}
