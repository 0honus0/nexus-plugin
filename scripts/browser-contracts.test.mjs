import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { FileClient } from '../plugins/file-manager/src/browser/file-client.ts';
import { WorkspaceClient } from '../plugins/workspace/src/browser/workspace-client.ts';
import {
	SessionCreateResultSchema,
	SessionReconnectResultSchema,
} from '../plugins/workspace/src/shared/workspace-types.ts';
import { OpenFileSessionResultSchema } from '../plugins/file-manager/src/shared/file-session-types.ts';
import { workspaceTitle } from '../plugins/workspace/src/browser/workspace-i18n.ts';
import { fileManagerTitle } from '../plugins/file-manager/src/browser/messages.ts';

for (const Client of [WorkspaceClient, FileClient]) {
	test(Client.name + ' binary operations end with either the owner or request', async () => {
		for (const stop of ['owner', 'request']) {
			const owner = new AbortController();
			const request = new AbortController();
			const begun = Promise.withResolvers();
			const http = {
				async request(_path, { signal }) {
					begun.resolve(signal);
					return new Promise((_, reject) =>
						signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
					);
				},
			};
			const pending = new Client({ app: { http } }, owner.signal).binary('sample', { signal: request.signal });
			const active = await begun.promise;
			const scopes = { owner, request };
			scopes[stop].abort();
			assert.ok(active.aborted);
			await assert.rejects(pending, { name: 'AbortError' });
			assert.equal(owner.signal.aborted, stop === 'owner');
			assert.equal(request.signal.aborted, stop === 'request');
		}
	});
}

test('terminal and file requests validate the same SSH challenge contract', () => {
	const fingerprint = 'SHA256:' + 'a'.repeat(43);
	const jump = { connectionId: randomUUID(), host: 'test.local', port: 22 };
	const challenge = { state: 'confirm-host', fingerprint, jump };
	for (const schema of [SessionCreateResultSchema, SessionReconnectResultSchema, OpenFileSessionResultSchema]) {
		assert.deepEqual(schema.parse({ result: challenge }).result, challenge);
		assert.equal(schema.safeParse({ result: { ...challenge, fingerprint: 'invalid' } }).success, false);
	}
});

test('application labels resolve region and fallback without a mounted view', () => {
	for (const title of [fileManagerTitle, workspaceTitle]) {
		assert.equal(title('zh-CN'), title('zh'));
		assert.notEqual(title('zh'), title('en'));
		assert.equal(title('fr'), title('en'));
		assert.equal(title(), title('en'));
	}
});
