import assert from 'node:assert/strict';
import test from 'node:test';
import { orderedActions, moveAction } from '../src/browser/files/toolbar-order.ts';
import { FilePreferences } from '../src/browser/file-preferences.ts';

test('action IDs follow the caller and skip missing buttons without discarding hidden positions', () => {
	const actions = [{ id: 'upload' }, { id: 'touch', hidden: true }, { id: 'refresh' }, { id: 'new' }];
	const ordered = orderedActions(actions, ['refresh', 'touch', 'gone', 'refresh', 'upload']);
	assert.deepEqual(
		ordered.map(({ id }) => id),
		['refresh', 'touch', 'upload', 'new'],
	);
	assert.deepEqual(moveAction(ordered, 0, 2), ['upload', 'touch', 'new', 'refresh']);
	assert.equal(moveAction(ordered, 0, -1), undefined);
	assert.equal(moveAction(ordered, 2, 3), undefined);
	assert.equal(moveAction(ordered, 1, 1), undefined);
	assert.deepEqual(
		orderedActions(actions, []).map(({ id }) => id),
		['upload', 'touch', 'refresh', 'new'],
	);
});

test('a lost toolbar response triggers a readback and never changes deletion settings', async () => {
	const requests = [];
	let saved = { order: [], hidden: [] };
	const draft = { order: ['refresh', 'upload'], hidden: ['search'] };
	const prefs = new FilePreferences({
		signal: new AbortController().signal,
		app: {
			log: { report() {} },
			http: {
				async json(path, schema, { method, body }) {
					assert.equal(path, 'preferences/toolbar');
					requests.push(method);
					if (method === 'PUT') {
						saved = JSON.parse(body);
						throw new Error('lost response');
					}
					return schema.parse(saved);
				},
			},
		},
	});
	await prefs.loadToolbar();
	assert.deepEqual(prefs.toolbar.value, saved);
	assert.equal(await prefs.saveToolbar(draft), false);
	assert.deepEqual(prefs.toolbar.value, draft);
	assert.equal(prefs.deletionLoaded.value, false);
	assert.deepEqual(requests, ['GET', 'PUT', 'GET']);
});
