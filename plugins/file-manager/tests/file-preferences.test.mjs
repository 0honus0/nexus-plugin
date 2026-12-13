import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { FilePreferences } from '../src/browser/file-preferences.ts';

for (const invalid of ['favorites', 'preferences']) {
	test(`invalid ${invalid} data does not block the other file setting`, async () => {
		const item = { id: randomUUID(), name: 'Notes', path: '/notes', version: 1, lastUsedAt: null };
		const reports = [];
		const requests = [];
		const data = { preferences: { confirmDeletion: false }, favorites: { items: [item] } };
		const preferences = new FilePreferences({
			signal: new AbortController().signal,
			app: {
				log: { report: (issue) => reports.push(issue) },
				http: {
					async json(path, schema) {
						requests.push(path);
						return schema.parse(path === invalid && requests.length <= 2 ? {} : data[path]);
					},
				},
			},
		});
		const deletion = preferences.refreshDeletion();
		const favorites = preferences.refreshFavorites();
		assert.equal(preferences.refreshDeletion(), deletion);
		assert.equal(preferences.refreshFavorites(), favorites);
		await Promise.all([deletion, favorites]);
		assert.equal(reports.length, 1);
		assert.equal(preferences.deletionLoaded.value, invalid !== 'preferences');
		assert.equal(preferences.confirmDeletion.value, invalid === 'preferences');
		assert.equal(preferences.favoritesLoaded.value, invalid !== 'favorites');
		assert.deepEqual(preferences.favorites.value, invalid === 'favorites' ? [] : [item]);
		if (invalid === 'preferences') await preferences.refreshDeletion();
		else await preferences.refreshFavorites();
		assert.deepEqual(requests, ['preferences', 'favorites', invalid]);
		assert.equal(preferences.confirmDeletion.value, false);
		assert.deepEqual(preferences.favorites.value, [item]);
		assert.equal(preferences.deletionLoaded.value, true);
		assert.equal(preferences.favoritesLoaded.value, true);
	});
}

test('deletion confirmation serializes changes across windows and shares a duplicate pending value', async () => {
	const replies = [];
	const preferences = new FilePreferences({
		signal: new AbortController().signal,
		app: {
			log: { report: assert.fail },
			http: {
				async json(path, schema, request) {
					assert.equal(path, 'preferences');
					if (request.method === 'GET') return schema.parse({ confirmDeletion: true });
					const reply = Promise.withResolvers();
					replies.push({ ...reply, value: JSON.parse(request.body) });
					await reply.promise;
					return schema.parse(JSON.parse(request.body));
				},
			},
		},
	});
	await preferences.refreshDeletion();
	const disable = preferences.setConfirmDeletion(false);
	const duplicate = preferences.setConfirmDeletion(false);
	const enable = preferences.setConfirmDeletion(true);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(replies.length, 1);
	assert.equal(replies[0].value.confirmDeletion, false);
	replies[0].resolve();
	await Promise.all([disable, duplicate]);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(replies.length, 2);
	assert.equal(replies[1].value.confirmDeletion, true);
	replies[1].resolve();
	await enable;
	assert.equal(preferences.confirmDeletion.value, true);
});

test('a timed-out preference change only rechecks the server and does not block the next change', async (t) => {
	const owner = new AbortController();
	const calls = [];
	const reports = [];
	const deadlines = [];
	t.mock.method(AbortSignal, 'timeout', (ms) => {
		assert.equal(ms, 15_000);
		const deadline = new AbortController();
		deadlines.push(deadline);
		return deadline.signal;
	});
	const preferences = new FilePreferences({
		signal: owner.signal,
		app: {
			log: { report: (issue) => reports.push(issue) },
			http: {
				async json(path, schema, { method, body, signal }) {
					assert.equal(path, 'preferences');
					calls.push(method);
					if (calls.length === 2) deadlines.at(-1).abort(new DOMException('test deadline', 'TimeoutError'));
					signal.throwIfAborted();
					if (method === 'GET') return schema.parse({ confirmDeletion: calls.length > 1 });
					return schema.parse(JSON.parse(body));
				},
			},
		},
	});
	await preferences.refreshDeletion();
	assert.equal(preferences.confirmDeletion.value, false);
	await preferences.setConfirmDeletion(true);
	assert.deepEqual(calls, ['GET', 'PUT', 'GET']);
	assert.equal(preferences.confirmDeletion.value, true);
	assert.equal(reports.length, 1);
	await preferences.setConfirmDeletion(false);
	assert.equal(preferences.confirmDeletion.value, false);
	assert.equal(owner.signal.aborted, false);
	assert.deepEqual(calls, ['GET', 'PUT', 'GET', 'PUT']);
	assert.equal(calls.length, deadlines.length);
});
