import test from 'node:test';
import assert from 'node:assert/strict';
import { effectScope, nextTick, ref } from 'vue';
import { useWorkspaceSessions } from '../src/browser/use-workspace-sessions.ts';

function setup(t) {
	const scope = effectScope();
	t.after(() => scope.stop());
	const signal = new AbortController().signal;
	const requests = [];
	const ctx = {
		signal,

		use: () => () => {},

		app: {
			lifecycle: { state: { value: { foreground: true } } },
			state: { subscribe: () => () => {} },
			http: {
				json: (path, _, options) => {
					assert.equal(path, 'sessions');
					const pending = Promise.withResolvers();
					requests.push({ ...pending, body: JSON.parse(options.body) });
					return pending.promise;
				},
			},
			log: { report: assert.fail },
		},
	};
	const state = scope.run(() =>
		useWorkspaceSessions({
			ctx,
			view: {
				signal,

				onBeforeClose: () => () => {},
			},
		}),
	);
	const item = {
		id: 'saved',
		type: 'ssh',
		credentialTarget: null,
		host: 'alpha',
		port: 22,
		tags: [],
		updatedAt: 123,
	};
	const catalog = ref({ connections: [item] });
	state.connections.value = {
		catalog,

		acceptHost: (_, host) => ({ hostKeyFingerprint: host.fingerprint }),
	};

	const change = () => {
		catalog.value = { connections: [{ ...item, host: 'beta', updatedAt: 456 }] };
	};

	const ask = async (index) => {
		requests[index].resolve({ result: { state: 'confirm-host', fingerprint: 'SHA256:' + 'a'.repeat(43) } });
		await requests[index].promise;
		await nextTick();
	};

	return { state, requests, change, ask };
}

test('first dial and confirmation submit the same selected profile revision', async (t) => {
	const { state, requests, ask } = setup(t);
	state.start('saved');
	await ask(0);
	assert.equal(state.host.value.address.host, 'alpha');
	state.confirmHost();
	assert.deepEqual(
		requests.map((r) => r.body.expectedUpdatedAt),
		[123, 123],
	);
	assert.equal(requests[1].body.hostKeyFingerprint, 'SHA256:' + 'a'.repeat(43));
	state.cancelConnect();
});

for (const stage of ['before', 'during']) {
	test(
		'a profile edit ' + stage + ' confirmation retires the first attempt without following the edited profile',
		async (t) => {
			const { state, requests, change, ask } = setup(t);
			state.start('saved');
			if (stage === 'before') change();
			await ask(0);
			if (stage === 'during') change();
			await nextTick();
			assert.equal(state.host.value, undefined);
			state.confirmHost();
			assert.equal(requests.length, 1);
			state.start('saved');
			assert.deepEqual(requests[1].body, { connectionId: 'saved', expectedUpdatedAt: 456 });
			state.cancelConnect();
		},
	);
}
