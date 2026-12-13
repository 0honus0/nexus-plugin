import assert from 'node:assert/strict';
import test from 'node:test';
import { credentialTarget } from '../../../shared/browser/connections/credential-target.ts';

const credentials = [
	{ id: 'key', type: 'privateKey' },
	{ id: 'password', type: 'password' },
];
const ssh = { id: 'host', type: 'ssh', credentialId: 'key' };
const proxy = { kind: 'proxy', credentialId: 'password' };
const jump = { ...ssh, id: 'jump' };
const target = { ...ssh, route: { kind: 'jump', connectionIds: ['jump', 'next'] } };

test('authentication repair chooses the first incomplete profile in route order', () => {
	const next = { ...jump, id: 'next', credentialId: null };
	assert.equal(credentialTarget({ ...target, credentialId: null }, [jump, next], credentials), 'host');
	assert.equal(credentialTarget(target, [next, { ...jump, credentialId: 'missing' }], credentials), 'jump');
	assert.equal(credentialTarget(target, [next, jump], credentials), 'next');
	assert.equal(credentialTarget(target, [next], credentials), 'host');
	assert.equal(credentialTarget(target, [next, { ...jump, route: proxy }], credentials), 'host');
	assert.equal(credentialTarget(target, [jump, { ...next, credentialId: 'password' }], credentials), undefined);
});

test('an unconfirmed catalog cannot invalidate a saved reference, proxies support anonymous or password', () => {
	for (const credentialId of ['missing', 'key', 'password', null]) {
		const item = { ...ssh, route: { ...proxy, credentialId } };
		assert.equal(credentialTarget(item, []), undefined);
		assert.equal(
			credentialTarget(item, [], credentials),
			credentialId === 'missing' || credentialId === 'key' ? 'host' : undefined,
		);
	}
});

test('desktop password repair preserves anonymous VNC', () => {
	for (const type of ['vnc', 'rdp']) {
		assert.equal(
			credentialTarget({ ...ssh, type, credentialId: null }, [], credentials),
			type === 'vnc' ? undefined : 'host',
		);
		assert.equal(credentialTarget({ ...ssh, type }, [], credentials), 'host');
		assert.equal(credentialTarget({ ...ssh, type, credentialId: 'password' }, [], credentials), undefined);
	}
});
