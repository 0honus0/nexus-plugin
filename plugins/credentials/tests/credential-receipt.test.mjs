import assert from 'node:assert/strict';
import test from 'node:test';
import { PluginHttpError } from 'nexus-terminal/browser';
import { CredentialCreation } from '../src/browser/credential-creation.ts';
import { CredentialsClient } from '../src/browser/credentials-client-api.ts';

function context(steps) {
	const signal = new AbortController().signal;
	const requests = [];
	const notices = [];
	const client = new CredentialsClient({
		signal,
		app: {
			tasks: { run: (fn) => fn(signal) },
			log: { report: (message) => notices.push(message.code) },
			state: { subscribe() {} },
			http: {
				async json(path, schema, options) {
					assert.equal(path, '/credentials');
					if (!options.method) return { items: [], revision: 7 };
					assert.equal(options.method, 'POST');
					const { credential, ...receipt } = JSON.parse(options.body);
					requests.push({ receipt, write: !!credential });
					const next = steps.shift();
					if (next instanceof Error) throw next;
					return schema.parse(next);
				},
			},
		},
	});
	return { client, requests, notices };
}

const value = { name: 'sample', username: 'qa', type: 'password', password: crypto.randomUUID() };
const summary = {
	id: crypto.randomUUID(),
	name: 'sample',
	username: 'qa',
	type: 'password',
	hasPassphrase: false,
	createdAt: 1,
	updatedAt: 1,
};

test('lost create response: unchanged retry requests only the exact receipt, a fresh form can create a second item', async () => {
	const { client, requests, notices } = context([new TypeError(), summary, { ...summary, id: crypto.randomUUID() }]);
	const creation = new CredentialCreation();

	const submit = (intent) => client.save(value, undefined, undefined, { creation: intent });

	await assert.rejects(submit(creation), /CREDENTIALS_CREATE_UNCONFIRMED/);
	assert.equal(requests.length, 1);
	assert.deepEqual(await submit(creation), summary);
	assert.deepEqual(requests[0].receipt, requests[1].receipt);
	assert.deepEqual(Object.keys(requests[1].receipt).sort(), ['draftId', 'observedRevision', 'requestId']);
	assert.equal(requests[1].receipt.observedRevision, 7);
	await submit(new CredentialCreation());
	assert.notEqual(requests[2].receipt.requestId, requests[0].receipt.requestId);
	assert.deepEqual(
		requests.map((r) => r.write),
		[true, false, true],
	);
	assert.equal(client.items.value.length, 2);
	assert.deepEqual(notices, ['CREDENTIALS_SAVED', 'CREDENTIALS_SAVED']);
});

test('a changed draft keeps the operation ID but can never claim a previous receipt', async () => {
	const conflict = new PluginHttpError(409, 'CREDENTIALS_CREATE_CHANGED');
	const { client, requests } = context([new TypeError(), conflict, conflict]);
	const creation = new CredentialCreation();
	await assert.rejects(client.save(value, undefined, undefined, { creation }));
	creation.changed();
	for (let i = 0; i < 2; i++)
		await assert.rejects(
			client.save({ ...value, password: crypto.randomUUID() }, undefined, undefined, { creation }),
			(e) => e === conflict,
		);
	assert.equal(requests[1].receipt.requestId, requests[0].receipt.requestId);
	assert.notEqual(requests[1].receipt.draftId, requests[0].receipt.draftId);
	assert.deepEqual(requests[1].receipt, requests[2].receipt);
	assert.deepEqual(
		requests.map((r) => r.write),
		[true, false, false],
	);
	assert.equal(client.items.value.length, 0);
});

test('only an explicit unseen answer can resend a write; an ambiguous lookup cannot', async () => {
	for (const cause of [
		new TypeError(),
		new PluginHttpError(404, 'OTHER_UNAVAILABLE'),
		new PluginHttpError(500, 'CREDENTIALS_CREATE_UNSEEN'),
		new PluginHttpError(404, 'CREDENTIALS_CREATE_UNSEEN'),
	]) {
		const { client, requests } = context([new TypeError(), cause, summary]);
		const creation = new CredentialCreation();

		const submit = () => client.save(value, undefined, undefined, { creation });

		await assert.rejects(submit());
		if (cause.status === 404 && cause.code === 'CREDENTIALS_CREATE_UNSEEN') {
			await submit();
			assert.deepEqual(
				requests.map((r) => r.write),
				[true, false, true],
			);
			assert.deepEqual(requests[0].receipt, requests[2].receipt);
		} else {
			await assert.rejects(submit());
			assert.deepEqual(
				requests.map((r) => r.write),
				[true, false],
			);
		}
	}
});

test('editor sends its original version for edits and deletion, then refreshes data without retrying a conflict', async () => {
	const signal = new AbortController().signal;
	const requests = [];
	const stale = new PluginHttpError(409, 'CREDENTIALS_ITEM_CHANGED');
	let reads = 0;
	const client = new CredentialsClient({
		signal,
		app: {
			state: { subscribe() {} },
			log: { report() {} },
			tasks: { run: (fn) => fn(signal) },
			http: {
				async json(path, _schema, options) {
					if (!options.method) {
						reads++;
						return { revision: 2, items: [{ ...summary, updatedAt: 2 }] };
					}
					requests.push([options.method, path]);
					throw stale;
				},
			},
		},
	});
	const view = { signal };
	await assert.rejects(client.save({ name: 'Edit' }, summary.id, view, { expectedUpdatedAt: 1 }), (e) => e === stale);
	client.report(stale, signal);
	await client.refresh();
	assert.equal(reads, 1);
	assert.equal(client.items.value[0].updatedAt, 2);
	await assert.rejects(client.remove(summary.id, view, 1), (e) => e === stale);
	assert.deepEqual(
		requests,
		['PATCH', 'DELETE'].map((method) => [method, '/credentials/' + summary.id + '?expectedUpdatedAt=1']),
	);
});
