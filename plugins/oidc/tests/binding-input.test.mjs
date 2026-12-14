import assert from 'node:assert/strict';
import test from 'node:test';
import { OidcBindingInputSchema, OidcIssuerInputSchema } from '../src/shared/oidc-http-types.ts';

const issuer = 'https://example.test/tenant';

test('OIDC issuers cannot carry an empty query or fragment, including discovery URLs', () => {
	for (const url of [issuer, issuer + '/.well-known/openid-configuration']) {
		assert.equal(OidcIssuerInputSchema.parse(url), issuer);
		for (const suffix of ['?', '#', '?query', '#fragment'])
			assert.equal(OidcIssuerInputSchema.safeParse(url + suffix).success, false);
	}
	assert.equal(OidcIssuerInputSchema.parse(issuer + '%3F'), issuer + '%3F');
});

test('OIDC client secret limits count UTF-8 bytes, not UTF-16 units', () => {
	const form = { issuer, clientId: 'client', origin: 'https://app.example.test', authMethod: 'client_secret_basic' };

	const accepted = (clientSecret) => OidcBindingInputSchema.safeParse({ ...form, clientSecret }).success;

	for (const exact of ['x'.repeat(4096), '字'.repeat(1365) + 'a', '🔑'.repeat(1024)]) {
		assert.equal(accepted(exact), true);
		assert.equal(accepted(exact + 'x'), false);
	}
	assert.equal(accepted(''), true);
	assert.equal(accepted(undefined), true);
});
