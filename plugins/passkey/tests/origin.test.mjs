import assert from 'node:assert/strict';
import test from 'node:test';
import { PasskeyOriginSchema } from '../src/shared/passkey-http-types.ts';

test('passkey origins match the native relying party domain and scheme rules', () => {
	for (const value of ['https://nexus.example', 'https://nexus.example:8443', 'http://localhost:8090']) {
		assert.equal(PasskeyOriginSchema.parse(value), value);
	}
	for (const value of [
		'https://127.0.0.1',
		'https://[::1]',
		'http://127.0.0.1:8090',
		'http://[::1]:8090',
		'https://nexus.example/',
		'https://name@nexus.example',
		'http://nexus.example',
		'https://nexus.example/a',
		'file:///tmp',
	]) {
		assert.equal(PasskeyOriginSchema.safeParse(value).success, false, value);
	}
});
