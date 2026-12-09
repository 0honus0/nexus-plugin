import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PluginContextApi, PluginViewApi } from 'nexus-terminal/browser';
import { CredentialsClient } from '../src/browser/credentials-client-api.js';
import type { Credential, CredentialsSnapshot } from '../src/shared/credentials-types.js';

function fixture(initialRevision?: number) {
	let subscriptions = 0;
	let reads = 0;
	let fail = false;
	let observer!: { updated(value: { revision: number }): void; unconfirmed?(): void };
	const responses: Promise<CredentialsSnapshot>[] = [];
	const writes: (Credential | Promise<Credential>)[] = [];
	const signal = new AbortController().signal;
	const client = new CredentialsClient({
		signal,
		app: {
			state: {
				subscribe(_name: string, _schema: unknown, next: typeof observer) {
					subscriptions++;
					if (fail) throw new Error('fixture subscription failed');
					observer = next;
					if (initialRevision !== undefined) next.updated({ revision: initialRevision });
				},
			},
			http: {
				async json(_path: string, _schema: unknown, options?: RequestInit) {
					if (options?.method === 'POST' || options?.method === 'PATCH') {
						const item = writes.shift();
						assert.ok(item);
						return item;
					}
					if (options?.method === 'DELETE') return;
					reads++;
					const response = responses.shift();
					assert.ok(response);
					return response;
				},
			},
			tasks: { run: (work: (signal: AbortSignal) => Promise<unknown>) => work(signal) },
			log: { report() {} },
		},
	} as unknown as PluginContextApi);
	return {
		client,
		responses,
		writes,

		counts: () => [subscriptions, reads],

		fail: (value: boolean) => {
			fail = value;
		},

		observer: () => observer,
	};
}

const fixtureCredential: Credential = {
	id: 'f89f14a1-792d-48ea-93c7-3c34ec7bb37c',
	name: 'Saved credential',
	username: 'fixture',
	type: 'password',
	hasPassphrase: false,
	createdAt: 1,
	updatedAt: 1,
};

test('a failed subscription can be registered again on refresh', async () => {
	const f = fixture();
	f.fail(true);
	await assert.rejects(f.client.refresh(), /fixture subscription failed/u);
	f.fail(false);
	f.responses.push(Promise.resolve({ revision: 0, items: [] }));
	await f.client.refresh();
	assert.deepEqual(f.counts(), [2, 1]);
});

test('reconfirms catalog metadata at the same revision after topic withdrawal and ignores the old read', async () => {
	const f = fixture();
	const old = fixtureCredential;
	const fresh = { ...old, name: 'New fixture' };
	f.responses.push(Promise.resolve({ revision: 0, items: [old] }));
	await f.client.refresh();
	const pending = Promise.withResolvers<CredentialsSnapshot>();
	f.responses.push(pending.promise, Promise.resolve({ revision: 0, items: [fresh] }));
	const reading = f.client.refresh();
	await Promise.resolve();
	f.observer().unconfirmed?.();
	pending.resolve({ revision: 0, items: [old] });
	await reading;
	f.observer().updated({ revision: 0 });
	await Promise.resolve();
	assert.deepEqual(f.counts(), [1, 3]);
	assert.deepEqual(f.client.items.value, [fresh]);
});

test('completes the first catalog load when a credential is saved during the read with no state connection', async () => {
	const f = fixture();
	const old = Promise.withResolvers<CredentialsSnapshot>();
	const newItem: Credential = {
		...fixtureCredential,
		id: '683ac983-e9cf-4cab-8d4a-4d91e5581617',
		name: 'New credential',
	};
	f.responses.push(old.promise, Promise.resolve({ revision: 2, items: [fixtureCredential, newItem] }));
	f.writes.push(newItem);
	const reading = f.client.refresh();
	await Promise.resolve();
	assert.deepEqual(f.counts(), [1, 1]);
	await f.client.create({ type: 'password', username: 'fixture', password: 'fixture-password', name: newItem.name });
	old.resolve({ revision: 1, items: [fixtureCredential] });
	await reading;
	assert.equal(f.client.loaded.value, true);
	assert.deepEqual(f.client.items.value, [fixtureCredential, newItem]);
	assert.equal(f.client.pending.value, 0);
});

test('coalesces reads across views and retries once for a burst of newer revisions', async () => {
	const f = fixture(0);
	const firstRead = Promise.withResolvers<CredentialsSnapshot>();
	const controller = new AbortController();
	f.responses.push(firstRead.promise, Promise.resolve({ revision: 10, items: [] }));
	const readers = Array.from({ length: 20 }, () => f.client.refresh());
	const editor = f.client.refresh(controller.signal);
	await Promise.resolve();
	assert.deepEqual(f.counts(), [1, 1]);
	controller.abort();
	await assert.rejects(editor, { name: 'AbortError' });
	for (let revision = 1; revision <= 10; revision++) f.observer().updated({ revision });
	firstRead.resolve({ revision: 0, items: [] });
	await Promise.all(readers);
	assert.deepEqual(f.counts(), [1, 2]);
	assert.equal(f.client.loaded.value, true);
});

test('a delayed save response cannot restore a credential that was deleted', async () => {
	const f = fixture();
	f.responses.push(Promise.resolve({ revision: 1, items: [fixtureCredential] }));
	await f.client.refresh();
	const ack = Promise.withResolvers<Credential>();
	f.writes.push(ack.promise);
	const saved = { ...fixtureCredential, name: 'Edited credential', updatedAt: 2 };
	const saving = f.client.save({ name: saved.name }, saved.id);
	await f.client.remove(saved.id, {} as PluginViewApi);
	f.responses.push(Promise.resolve({ revision: 3, items: [] }));
	ack.resolve(saved);
	assert.deepEqual(await saving, saved);
	assert.deepEqual(f.client.items.value, []);
	await f.client.refresh();
	assert.deepEqual(f.counts(), [1, 2]);
});
