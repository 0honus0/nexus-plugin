import assert from 'node:assert/strict';
import test from 'node:test';
import { describeFileError } from '../src/browser/file-manager-error.ts';

test('diagnostics retain declared sources without inferring them from code spelling or type', () => {
	for (const code of [3, 'SSH_NEW', 'SSH_TOOLS_OTHER']) {
		assert.equal(describeFileError({ code }, 'read', 'FALLBACK').source, 'file-manager');
	}
	const error = new Error('private', {
		cause: { source: 'provider', code: 3, operation: 'untrusted', private: true },
	});
	assert.deepEqual(describeFileError(error, 'read', 'FALLBACK'), {
		source: 'provider',
		operation: 'read',
		code: 3,
		level: undefined,
	});
	const invalid = { source: 'invalid field', code: 'SSH_ERROR', message: 'private' };
	invalid.cause = invalid;
	assert.deepEqual(describeFileError(invalid, 'read', 'FALLBACK'), {
		source: 'file-manager',
		operation: 'read',
		code: 'FALLBACK',
	});
});
