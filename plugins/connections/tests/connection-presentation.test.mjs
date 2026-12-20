import assert from 'node:assert/strict';
import test from 'node:test';
import { suggestedConnectionName } from '../src/browser/connection-presentation.ts';
import { ConnectionInputSchema } from '../src/shared/connection-types.ts';

test('a long host fits the suggested name without truncating the destination', () => {
	const host = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.');
	const name = suggestedConnectionName(host);
	const input = ConnectionInputSchema.parse({ type: 'ssh', name, host, port: 22 });
	assert.equal(input.name, host.slice(0, 120));
	assert.equal(input.host, host);
	assert.equal(suggestedConnectionName('short.example'), 'short.example');
});

test('copied names keep the localized suffix and intact surrogate pairs', () => {
	for (const suffix of [' 副本', ' copy']) {
		const stem = 'a'.repeat(119 - suffix.length);
		const name = suggestedConnectionName(stem + '📦📦📦', suffix);
		assert.equal(name, stem + suffix);
		assert.ok(name.isWellFormed());
	}
});
