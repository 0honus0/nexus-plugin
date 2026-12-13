import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp, effectScope, ref } from 'vue';
import { useFiles } from '../src/browser/use-files.ts';
import { useFileOperations } from '../src/browser/files/use-file-operations.ts';
import { WorkspaceFilesState, workspaceFilesStateKey } from '../src/browser/files/workspace-files-state.ts';
import { workspaceTransfersKey } from '../src/browser/transfers/workspace-transfers.ts';
import { fileMenuContext, fileMenuTargets } from '../src/browser/files/file-menu.ts';
import { fileSuffix } from '../src/browser/files/file-suffix.ts';

function panel(t, json) {
	const scope = effectScope();
	t.after(() => scope.stop());
	const app = createApp({});
	const shared = scope.run(() => new WorkspaceFilesState(ref([{ id: 'session' }]), ref([])));
	app.provide(workspaceFilesStateKey, shared);
	app.provide(workspaceTransfersKey, {});
	const context = { signal: new AbortController().signal, app: { http: { json }, log: { report: assert.fail } } };
	const active = ref(false);
	const files = app.runWithContext(() =>
		scope.run(() =>
			useFiles(
				context,
				'session',
				context.signal,
				ref('.'),
				() => active.value,
				() => true,
			),
		),
	);
	return { files, shared, active, scope, context, app };
}

test('initial read waits for a visible panel, reuses a pending read and drops a late response after disposal', async (t) => {
	const requests = [];
	const { active, files, shared, scope } = panel(t, async (path, schema, { signal }) => {
		const reply = Promise.withResolvers();
		requests.push({ path, signal, ...reply });
		return schema.parse(await reply.promise);
	});

	const tick = () => new Promise((resolve) => setImmediate(resolve));

	await tick();
	assert.equal(requests.length, 0);
	active.value = true;
	active.value = false;
	active.value = true;
	await tick();
	assert.equal(requests.length, 1);
	requests[0].resolve({ path: '/home', entries: [], truncated: false });
	await tick();
	assert.equal(files.path.value, '/home');
	active.value = false;
	active.value = true;
	await tick();
	assert.equal(requests.length, 1);
	active.value = false;
	shared.changed();
	await tick();
	assert.equal(requests.length, 1);
	active.value = true;
	await tick();
	assert.equal(requests.length, 2);
	scope.stop();
	assert.equal(requests[1].signal.aborted, true);
	requests[1].resolve({ path: '/late', entries: [], truncated: false });
	await tick();
	assert.equal(files.path.value, '/home');
});

test('a long press outside the selection keeps the deletion preview and request pinned to the selected paths', async (t) => {
	const sent = [];
	const response = Promise.withResolvers();
	const { app, scope, context, files } = panel(t, async (path, _schema, options) => {
		assert.equal(path, 'sessions/session/files/remove');
		sent.push(JSON.parse(options.body).paths);
		await response.promise;
	});
	const operations = app.runWithContext(() =>
		scope.run(() =>
			useFileOperations(
				{
					context,

					get() {},
				},
				'session',
				context.signal,
				files,
			),
		),
	);
	const selected = [
		{ path: '/dir/a', name: 'a' },
		{ path: '/dir/b', name: 'b' },
	];
	const other = { path: '/dir/c', name: 'c' };
	const menu = fileMenuContext(other, true, selected);
	operations.open('remove', fileMenuTargets(menu, selected).entries);
	operations.close();
	assert.equal(sent.length, 0);
	assert.deepEqual(
		selected.map((item) => item.name),
		['a', 'b'],
	);
	operations.open('remove', fileMenuTargets(menu, selected).entries);
	selected.splice(0, 2, other);
	assert.deepEqual(
		operations.state.entries.map((item) => item.name),
		['a', 'b'],
	);
	const first = operations.save();
	await operations.save();
	assert.deepEqual(sent, [['/dir/a', '/dir/b']]);
	response.resolve();
	await first;
	assert.equal(operations.state.kind, undefined);
});

test('long file names preserve compound suffixes but dotfiles and directories do not lose their names', () => {
	assert.equal(fileSuffix({ name: 'a'.repeat(200) + '.tar.bz2', kind: 'file' }), '.tar.bz2');
	assert.equal(fileSuffix({ name: 'example.json', kind: 'file' }), '.json');
	assert.equal(fileSuffix({ name: '.env', kind: 'file' }), '');
	assert.equal(fileSuffix({ name: 'images.2026', kind: 'directory' }), '');
});
