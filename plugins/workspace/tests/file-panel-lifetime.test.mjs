import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope, nextTick, shallowReactive, shallowRef } from 'vue';
import { useWorkspaceFilePane } from '../src/browser/workspace-file-window.ts';

test('tab ownership survives panel remount while directory operations retain the actual file binding', async () => {
	const old = 'a'.repeat(64);
	const current = 'b'.repeat(64);
	const pins = new Map();
	const calls = [];
	const files = shallowRef({
		openSession(id, { endpoint }) {
			if (!pins.has(id)) pins.set(id, endpoint.binding);
			return pins.get(id);
		},

		closeSession: assert.fail,
	});
	const plugin = new AbortController();
	const http = {
		async json(url, _schema, { signal }) {
			calls.push({ url, signal });
			return { path: '/fixture' };
		},
	};
	const props = shallowReactive({
		session: { id: 'tab', connectionId: 'catalog', endpoint: { binding: old } },
		active: false,
		terminalAvailable: true,
		ctx: { app: { http }, signal: plugin.signal },
	});
	const initial = effectScope();
	const panel = initial.run(() => useWorkspaceFilePane(props, files));
	assert.equal(pins.size, 0);
	props.active = true;
	await nextTick();
	const directory = panel.terminalDirectory.value;
	const signal = new AbortController().signal;
	assert.equal(await directory.read(signal), '/fixture');
	assert.equal(calls[0].url, 'sessions/tab/terminal-directory?expectedBinding=' + old);
	props.active = false;
	await nextTick();
	assert.equal(panel.opened.value.binding, old);
	props.session = { ...props.session, endpoint: { binding: current } };
	assert.equal(calls[0].signal.aborted, true);
	await assert.rejects(directory.change('/stale', signal), { name: 'AbortError' });
	initial.stop();
	props.active = true;
	const remount = effectScope();
	const next = remount.run(() => useWorkspaceFilePane(props, files));
	assert.equal(next.opened.value.binding, old);
	assert.equal(next.terminalDirectory.value, undefined);
	files.value = { openSession: (_id, target) => target.endpoint.binding };
	await nextTick();
	const fresh = next.terminalDirectory.value;
	await fresh.change('/fixture', signal);
	assert.equal(calls[1].url, 'sessions/tab/terminal-directory?expectedBinding=' + current);
	files.value = undefined;
	assert.equal(calls[1].signal.aborted, true);
	assert.equal(next.terminalDirectory.value, undefined);
	await nextTick();
	assert.equal(next.opened.value, undefined);
	await assert.rejects(fresh.read(signal), { name: 'AbortError' });
	remount.stop();
});
