import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, nextTick, reactive } from 'vue';
import { useServerStatus } from '../src/browser/status/use-server-status.ts';

test('status startup and retry failures stop loading and old callbacks cannot affect a new subscription', async (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const sockets = [];
	const close = t.mock.fn();
	const props = reactive({
		ctx: {
			app: {
				ws: {
					connect(_url, options) {
						sockets.push(options);
						if (sockets.length === 1) throw new Error('connection refused');
						return { close };
					},
				},
			},
		},
		enabled: true,
		sessionId: 'fixture',
	});
	const status = scope.run(() => useServerStatus(props));
	assert.equal(status.loading.value, false);
	assert.equal(status.error.value.code, 'WORKSPACE_STATUS_UNAVAILABLE');
	props.enabled = false;
	await nextTick();
	props.enabled = true;
	await nextTick();
	assert.equal(status.loading.value, true);
	sockets[0].autoReconnect.onFailed();
	assert.equal(status.error.value, undefined);
	sockets[1].autoReconnect.onFailed();
	assert.equal(status.loading.value, false);
	assert.equal(status.error.value.code, 'WORKSPACE_STATUS_UNAVAILABLE');
	scope.stop();
	assert.equal(close.mock.callCount(), 1);
});
