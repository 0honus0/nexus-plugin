import assert from 'node:assert/strict';
import test from 'node:test';
import { terminalErrorCode } from '../src/browser/workspace-error.ts';

test('terminal failures surface known codes and stop on cyclic causes', () => {
	const cause = new Error('private', { cause: { code: 'SSH_FAILED' } });
	assert.equal(terminalErrorCode(cause), 'SSH_FAILED');
	cause.cause = cause;
	assert.equal(terminalErrorCode(cause), 'WORKSPACE_OPERATION_FAILED');
});
