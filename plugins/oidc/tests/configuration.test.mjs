import assert from 'node:assert/strict';
import test from 'node:test';
import { requestOidcConfiguration } from '../src/browser/oidc-client-api.ts';

test('clearing OIDC configuration ends on deadline without replay or a late success', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const owner = new AbortController();
	const late = Promise.withResolvers();
	const signals = [];
	const http = {
		async json(path, _schema, { method, signal }) {
			assert.equal(path, '/configuration?expectedRevision=12');
			assert.equal(method, 'DELETE');
			signals.push(signal);
			return late.promise;
		},
	};
	const pending = requestOidcConfiguration(http, 'DELETE', owner.signal, '12');
	t.mock.timers.tick(30_000);
	await assert.rejects(pending, /OIDC_REQUEST_TIMEOUT/);
	assert.equal(owner.signal.aborted, false);
	assert.equal(signals.length, 1);
	assert.equal(signals[0].aborted, true);
	late.resolve({ config: null });
});

test('configuration requests cancel when the OIDC view is released', async () => {
	const owner = new AbortController();
	const http = {
		async json(_path, _schema, { signal }) {
			owner.abort();
			signal.throwIfAborted();
			assert.fail('missing view signal');
		},
	};
	await assert.rejects(requestOidcConfiguration(http, 'GET', owner.signal), { name: 'AbortError' });
});

test('configuration reads request a version; clear matches only the version shown and never retries conflicts', async () => {
	const calls = [];
	const http = {
		async json(path, schema, { method }) {
			calls.push([method, path]);
			if (method === 'GET')
				return schema.parse({
					config: null,
					callbackPath: '/login/oidc/callback',
					revision: '9007199254740993',
				});
			throw new Error('OIDC_CONFIGURATION_CHANGED');
		},
	};
	const signal = new AbortController().signal;
	const initial = await requestOidcConfiguration(http, 'GET', signal);
	await assert.rejects(
		requestOidcConfiguration(http, 'DELETE', signal, initial.revision),
		/OIDC_CONFIGURATION_CHANGED/,
	);
	assert.deepEqual(calls, [
		['GET', '/configuration?includeRevision=1'],
		['DELETE', '/configuration?expectedRevision=9007199254740993'],
	]);
});
