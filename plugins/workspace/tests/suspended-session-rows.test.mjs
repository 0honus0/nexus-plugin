import assert from 'node:assert/strict';
import test from 'node:test';
import { suspendedActions, suspendedSessionRows } from '../src/browser/suspended-session-rows.ts';

test('suspended actions distinguish endpoints and duplicate sessions without exposing internal IDs', () => {
	const sessions = [
		{ id: 'hidden-first', name: 'lab', endpoint: { host: '::1', port: 22 } },
		{ id: 'hidden-other', name: 'lab', endpoint: { host: '::1', port: 2222 } },
		{ id: 'hidden-last', name: 'lab', endpoint: { host: '[::1]', port: 22 } },
		{ id: 'hidden-lone', name: 'other', endpoint: { host: '::1', port: 22 } },
	];
	const rows = suspendedSessionRows(sessions, ({ port }) => '[::1]:' + port);
	assert.equal(new Set(rows.map(({ actionName }) => actionName)).size, sessions.length);
	for (const [index, row] of rows.entries()) {
		assert.equal(row.session, sessions[index]);
		assert.ok(!row.actionName.includes('hidden-'));
		assert.equal(row.address, '[::1]:' + row.session.endpoint.port);
		if (row.session.name === 'lab') assert.ok(row.actionName.includes(row.address));
		else assert.equal(row.actionName, row.session.name);
	}
	assert.notEqual(rows[0].ordinal, rows[2].ordinal);
	assert.equal(rows[1].ordinal, undefined);
});

test('session rows and close dialog agree on unavailable sessions and ownership', () => {
	for (const terminal of ['lost', 'closed']) {
		const actions = suspendedActions({ terminal, state: 'suspended' }, false);
		assert.equal(actions.canResume, false);
		assert.equal(actions.closeLabel, 'suspendedSession.removeRecord');
		assert.equal(actions.closeHint, 'suspendedSession.removeHint');
	}
	const own = suspendedActions({ state: 'attached', terminal: 'running' }, true);
	assert.equal(own.canResume, true);
	assert.equal(own.canClose, false);
	assert.equal(suspendedActions({ state: 'attached', terminal: 'running' }, false).canResume, false);
});
