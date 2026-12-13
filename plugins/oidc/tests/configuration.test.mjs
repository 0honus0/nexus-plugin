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
			assert.equal(path, '/configuration');
			assert.equal(method, 'DELETE');
			signals.push(signal);
			return late.promise;
		},
	};
	const pending = requestOidcConfiguration(http, 'DELETE', owner.signal);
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
