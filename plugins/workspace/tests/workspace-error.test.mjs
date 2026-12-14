import assert from 'node:assert/strict';
import test from 'node:test';
import { describeWorkspaceError } from '../../../shared/browser/workspace/workspace-error.ts';

test('diagnostics retain declared sources without inferring them from code spelling or type', () => {
	for (const code of [3, 'SSH_NEW', 'REMOTE_TOOLS_OTHER']) {
		assert.equal(describeWorkspaceError({ code }, 'read', 'FALLBACK').source, 'workspace');
		assert.equal(describeWorkspaceError({ code }, 'read', 'FALLBACK', 'file-manager').source, 'file-manager');
	}
	const error = new Error('private', {
		cause: { source: 'provider', code: 3, operation: 'untrusted', private: true },
	});
	assert.deepEqual(describeWorkspaceError(error, 'read', 'FALLBACK'), {
		source: 'provider',
		operation: 'read',
		code: 3,
		level: undefined,
	});
	const invalid = { source: 'invalid field', code: 'SSH_ERROR', message: 'private' };
	invalid.cause = invalid;
	assert.deepEqual(describeWorkspaceError(invalid, 'read', 'FALLBACK', 'file-manager'), {
		source: 'file-manager',
		operation: 'read',
		code: 'FALLBACK',
	});
});
