import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, ref } from 'vue';
import { PluginHttpError } from 'nexus-terminal/browser';
import { useSshRecovery } from '../src/browser/use-ssh-recovery.ts';

test('only transient responses retry automatically regardless of provider code spelling', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const scope = effectScope();
	t.after(() => scope.stop());
	const json = t.mock.fn(async () => {
		if (json.mock.callCount() === 0) throw new PluginHttpError(503, 'ALTERNATE_BUSY');
		throw new PluginHttpError(502, 'SSH_CONNECTION_TIMEOUT');
	});
	const signal = new AbortController().signal;
	const recovery = scope.run(() =>
		useSshRecovery(
			{ signal, app: { http: { json } } },
			'fixture',
			signal,
			() => true,
			{ attached: ref(true), sshLost: ref(true) },
			() => true,
		),
	);
	t.mock.timers.tick(2000);
	await Promise.resolve();
	assert.equal(recovery.phase.value, 'waiting');
	t.mock.timers.tick(4000);
	await Promise.resolve();
	assert.equal(recovery.phase.value, 'failed');
	t.mock.timers.tick(60000);
	assert.equal(json.mock.callCount(), 2);
});

test('reconnect only accepts a fingerprint through the current connections service', async (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const signal = new AbortController().signal;
	const fingerprint = 'SHA256:' + 'a'.repeat(43);
	const calls = [];

	const json = async (_, schema, options) => {
		calls.push(JSON.parse(options.body));
		return schema.parse({
			result: calls.length === 1 ? { state: 'confirm-host', fingerprint } : { state: 'reconnected' },
		});
	};

	const recovery = scope.run(() =>
		useSshRecovery(
			{ signal, app: { http: { json } } },
			'fixture',
			signal,
			() => true,
			{ attached: ref(true), sshLost: ref(true) },
			() => true,
		),
	);
	recovery.retry();
	await Promise.resolve();
	recovery.confirm(undefined);
	assert.equal(calls.length, 1);
	assert.equal(recovery.host.value.fingerprint, fingerprint);
	recovery.confirm({ acceptHost: (_, host) => ({ hostKeyFingerprint: host.fingerprint }) });
	assert.deepEqual(calls[1], { manual: true, hostKeyFingerprint: fingerprint });
	assert.equal(recovery.host.value, undefined);
});
