import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../src/browser/index.ts';

test('network formats display addresses without normalizing hosts or dropping ports', async () => {
	let network;
	await activate({
		provide(name, service) {
			assert.equal(name, 'network');
			network = service;
		},

		self: {
			readiness: {
				set(value) {
					assert.ok(network);
					assert.deepEqual(value, { state: 'ready' });
				},
			},
		},
	});
	assert.equal(network.parseQuickAddress('ssh://alice:private@server.test'), undefined);
	assert.deepEqual(network.parseQuickAddress('ssh -p 2222 alice@[::1]'), {
		username: 'alice',
		host: '::1',
		port: 2222,
	});
	const entries = [['b', 'a'], [], ['a']];
	assert.deepEqual(
		[...network.groupByTags(entries, (entry) => entry)],
		[
			['a', [entries[0], entries[2]]],
			['b', [entries[0]]],
			['', [entries[1]]],
		],
	);
	const longHost = 'h'.repeat(250);
	for (const suffix of ['-01', '-02']) {
		assert.equal(network.formatEndpoint({ host: longHost + suffix, port: 65535 }), longHost + suffix + ':65535');
	}
	for (const [host, expected] of [
		['Server.EXAMPLE', 'Server.EXAMPLE'],
		['服务器.测试', '服务器.测试'],
		['127.0.0.1', '127.0.0.1'],
		['::1', '[::1]'],
		['[::1]', '[::1]'],
		['fe80::1%eth0', '[fe80::1%eth0]'],
	]) {
		const endpoint = { host, port: 80 };
		assert.equal(network.formatHost(host), expected);
		assert.equal(network.formatEndpoint(endpoint), expected + ':80');
		assert.deepEqual(network.formatAddress(endpoint, 'team:user'), {
			prefix: 'team:user@' + expected,
			address: 'team:user@' + expected + ':80',
		});
	}
});
