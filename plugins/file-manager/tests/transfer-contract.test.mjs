import PQueue from 'p-queue';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { computed, createApp, effectScope, nextTick, ref } from 'vue';
import { FileClient } from '../src/browser/file-client.ts';
import { WorkspacePreviewFile } from '../src/browser/files/workspace-preview-file.ts';
import { PreviewSession } from '../src/browser/preview-document.ts';
import { previewFormat } from '../src/browser/preview-formats.ts';
import { transferReadout, transferRoute } from '../src/browser/transfers/transfer-view.ts';
import {
	transferLabel,
	transferPaths,
	groupTransferTasks,
	indexTransferTasks,
	transferIssueReason,
} from '../src/browser/transfers/transfer-presentation.ts';
import { useFileOperations } from '../src/browser/files/use-file-operations.ts';
import { treeFromDirectoryInput, treeManifest } from '../src/browser/files/transfer-tree.ts';
import { WorkspaceFilesState, workspaceFilesStateKey } from '../src/browser/files/workspace-files-state.ts';
import { WorkspaceTransfers, workspaceTransfersKey } from '../src/browser/transfers/workspace-transfers.ts';
import {
	FilePermissionsSchema,
	FileRemoveSchema,
	FileTransferSchema,
	SendFilesSchema,
} from '../src/shared/workspace-file-operation-types.ts';
import {
	SendMethodSchema,
	TransferEventSchema,
	isUncertainTransferError,
} from '../src/shared/workspace-transfer-types.ts';
import {
	ArchiveDownloadSelectionSchema,
	FolderUploadManifestSchema,
	TransferCancelSchema,
} from '../src/shared/workspace-transfer-http-types.ts';

const session = randomUUID();
const paths = Array.from({ length: 257 }, (_, i) => '/source/' + i);
const targets = Array.from({ length: 33 }, (_, expectedUpdatedAt) => ({
	connectionId: randomUUID(),
	destination: '/target',
	expectedUpdatedAt,
}));

const task = {
	id: randomUUID(),
	kind: 'copy',
	state: 'queued',
	label: 'a',
	source: 'source',
	destination: 'target',
	sessionIds: [session],
	paths,
	destinationPath: '/',
	bytes: 0,
	totalBytes: null,
	completedItems: 0,
	totalItems: paths.length,
	currentFile: '',
	speed: 0,
	fallback: false,
	createdAt: 1,
	updatedAt: 1,
	retryable: false,
};

test('transfer uncertainty requires an explicit outcome code', () => {
	for (const code of [
		'WORKSPACE_TRANSFER_UNKNOWN',
		'OPERATION_OUTCOME_UNKNOWN',
		'WORKSPACE_TRANSFER_ROLLBACK_FAILED',
		'SSH_TOOLS_TRANSFER_CLEANUP',
	]) {
		assert.equal(isUncertainTransferError(code), true);
	}
	for (const code of ['UNKNOWN_FILENAME', 'WORKSPACE_UNKNOWN_FORMAT', 404]) {
		assert.equal(isUncertainTransferError(code), false);
	}
});

test('accepted moves consume only their own cut even when the target panel closes', async (t) => {
	const signal = new AbortController().signal;
	const source = randomUUID();
	let onMessage;
	let move;
	const context = {
		signal,
		app: {
			http: {
				async json(path, schema, options) {
					assert.equal(path, 'sessions/' + session + '/files/transfer');
					assert.equal(JSON.parse(options.body).move, true);
					move = { ...task, id: randomUUID(), kind: 'move', sessionIds: [source, session] };
					return schema.parse(move);
				},
			},
			ws: {
				connect(_path, handlers) {
					onMessage = handlers.onMessage;
				},
			},
			log: { report: assert.fail },
		},
	};
	const shared = new WorkspaceFilesState(
		ref([{ id: source }, { id: session }]),
		computed(() => []),
	);
	t.after(() => shared.dispose());
	const transfers = new WorkspaceTransfers(context, signal, shared);
	t.after(() => transfers.dispose());
	const app = createApp({});
	app.provide(workspaceFilesStateKey, shared);
	app.provide(workspaceTransfersKey, transfers);
	const files = { path: ref('/target'), entries: ref([]), mutating: ref(false) };
	const scope = effectScope();
	t.after(() => scope.stop());
	const opened = [];
	const closed = [];
	const owned = ref();
	const operations = app.runWithContext(() =>
		scope.run(() =>
			useFileOperations(
				{
					context,

					get() {
						return owned.value;
					},

					openFileSession(id, connectionId, role) {
						opened.push({ id, connectionId, role });
						owned.value = { connectionId, state: 'opening' };
					},

					async closeSession(id) {
						closed.push(id);
						owned.value = undefined;
					},
				},
				session,
				signal,
				files,
			),
		),
	);
	shared.copy(source, ['/first'], 'cut');
	await operations.paste();
	const first = move;
	shared.copy(source, ['/next'], 'cut');
	await operations.paste();
	scope.stop();

	const complete = (item) =>
		onMessage(null, {
			data: JSON.stringify({
				type: 'changed',
				tasks: [{ ...item, state: 'completed' }],
				removed: [],
				progress: [],
				directorySessions: [],
			}),
		});

	complete(first);
	await nextTick();
	assert.deepEqual(shared.clipboard.value.paths, ['/next']);
	complete(move);
	await nextTick();
	assert.equal(shared.clipboard.value, undefined);
});

test('folder history and request both exclude skipped files, including a skipped root', async (t) => {
	const signal = new AbortController().signal;
	let submitted;
	const context = {
		signal,
		app: {
			http: {
				queue() {
					return this;
				},

				async stream(path) {
					assert.ok(path.endsWith('/preview'));
					return Response.json({ conflicts: ['skip.txt', 'folder/old.txt'] });
				},

				async upload(_path, { body }) {
					submitted = JSON.parse(body.get('manifest')).entries;
					return 204;
				},
			},
			ws: { connect() {} },
			log: { report: assert.fail },
		},
	};
	const shared = new WorkspaceFilesState(
		ref([]),
		computed(() => []),
	);
	t.after(() => shared.dispose());
	const transfers = new WorkspaceTransfers(context, signal, shared);
	t.after(() => transfers.dispose());
	const pending = transfers.uploadTree(session, '/target', [
		{ path: 'skip.txt', file: new File(['a'], 'skip.txt') },
		{ path: 'folder' },
		{ path: 'folder/old.txt', file: new File(['ab'], 'old.txt') },
		{ path: 'folder/new.txt', file: new File(['xyz'], 'new.txt') },
	]);
	await new Promise((resolve) => setImmediate(resolve));
	const [prompt] = transfers.uploadConflicts.value;
	assert.equal(prompt.label, 'skip.txt');
	assert.equal(transfers.open.value, true);
	assert.equal(transfers.focusedBatch.value, prompt.id);
	transfers.resolveUploadConflict(prompt.id, 'skip', true);
	await pending;
	const [item] = transfers.history.value;
	assert.deepEqual(
		submitted.map(({ path }) => path),
		['folder', 'folder/new.txt'],
	);
	assert.deepEqual(transfers.pathsFor(item), ['folder/', 'folder/new.txt']);
	assert.deepEqual(item.paths, ['/target/folder']);
	assert.equal(item.label, 'folder');
	assert.equal(item.completedItems, 2);
	assert.equal(item.bytes, 3);
});

test('a local cancel does not flicker or log a failure when the interrupted upload arrives before its acknowledgment', async (t) => {
	const signal = new AbortController().signal;
	const reports = [];
	let socket;
	const context = {
		signal,
		app: {
			http: {
				queue() {
					return this;
				},

				async upload(_path, { signal }) {
					return new Promise((_, reject) =>
						signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
					);
				},

				async json(path) {
					assert.equal(path, 'transfers/cancel');
				},
			},
			ws: {
				connect(_path, handlers) {
					socket = handlers;
				},
			},
			log: { report: (message) => reports.push(message.code) },
		},
	};
	const shared = new WorkspaceFilesState(
		ref([]),
		computed(() => []),
	);
	t.after(() => shared.dispose());
	const transfers = new WorkspaceTransfers(context, signal, shared);
	t.after(() => transfers.dispose());
	socket.onConnected();
	transfers.upload(session, '/', [new File(['hello'], 'note.txt')]);
	const [item] = transfers.tasks.value;
	await transfers.cancel([item]);
	await new Promise((resolve) => setImmediate(resolve));

	const change = (update) =>
		socket.onMessage(null, {
			data: JSON.stringify({
				type: 'changed',
				tasks: [update],
				removed: [],
				progress: [],
				directorySessions: [],
			}),
		});

	const record = {
		...item,
		state: 'failed',
		error: { source: 'file-manager', operation: 'transfer', code: 'WORKSPACE_UPLOAD_INTERRUPTED' },
	};
	change(record);
	assert.equal(transfers.history.value[0].state, 'canceled');
	assert.deepEqual(reports, []);
	change({ ...item, state: 'canceled' });
	assert.equal(transfers.history.value[0].state, 'canceled');
	assert.equal(transfers.canRetry(transfers.tasks.value[0]), true);
	// A disconnection with no local cancellation is not a user action.
	change({ ...record, id: randomUUID(), batchId: randomUUID() });
	assert.equal(transfers.tasks.value[1].state, 'failed');
	assert.deepEqual(reports, ['WORKSPACE_UPLOAD_INTERRUPTED']);
});

test('only a complete reconnect snapshot can retire local upload retry files', async (t) => {
	const signal = new AbortController().signal;
	let socket;
	const context = {
		signal,
		app: {
			http: {
				queue() {
					return this;
				},

				async upload() {
					return 204;
				},
			},
			ws: {
				connect(_path, handlers) {
					socket = handlers;
				},
			},
			log: { report: assert.fail },
		},
	};
	const shared = new WorkspaceFilesState(
		ref([]),
		computed(() => []),
	);
	t.after(() => shared.dispose());
	const transfers = new WorkspaceTransfers(context, signal, shared);
	t.after(() => transfers.dispose());

	const page = (tasks, more) => socket.onMessage(null, { data: JSON.stringify({ type: 'snapshot', tasks, more }) });

	socket.onConnected();
	transfers.upload(session, '/', [new File(['hello'], 'note.txt')]);
	const failed = { ...transfers.tasks.value[0], state: 'failed' };
	page([failed], false);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(transfers.canRetry(failed), true);
	socket.onDisconnected();
	socket.onConnected();
	page([task], true);
	assert.equal(transfers.canRetry(failed), true);
	assert.deepEqual(
		transfers.tasks.value.map(({ id }) => id),
		[failed.id],
	);
	socket.onDisconnected();
	socket.onConnected();
	const other = { ...task, id: randomUUID() };
	page([other], true);
	page([failed], false);
	assert.deepEqual(
		transfers.tasks.value.map(({ id }) => id),
		[other.id, failed.id],
	);
	assert.equal(transfers.canRetry(failed), true);
	socket.onDisconnected();
	socket.onConnected();
	page([], false);
	assert.equal(transfers.canRetry(failed), false);
	assert.deepEqual(transfers.tasks.value, []);
});

test('all transfer methods preserve the selected paths and targets in the request', async (t) => {
	const requests = [];
	const signal = new AbortController().signal;
	const scope = effectScope();
	t.after(() => scope.stop());
	const context = {
		signal,
		app: {
			http: {
				async json(path, schema, options) {
					assert.equal(path, 'sessions/' + session + '/files/send');
					assert.equal(options.headers['content-type'], 'application/json');
					requests.push(SendFilesSchema.parse(JSON.parse(options.body)));
					return schema.parse({ tasks: [] });
				},
			},
			ws: { connect() {} },
			log: { report: assert.fail },
		},
	};
	const app = createApp({});
	const catalog = ref(
		targets.map(({ connectionId, expectedUpdatedAt }) => ({
			id: connectionId,
			type: 'ssh',
			updatedAt: expectedUpdatedAt,
		})),
	);
	const servers = computed(() => catalog.value);
	const shared = scope.run(() => new WorkspaceFilesState(ref([]), servers));
	const transfers = new WorkspaceTransfers(context, signal, shared);
	t.after(() => transfers.dispose());
	app.provide(workspaceFilesStateKey, shared);
	app.provide(workspaceTransfersKey, transfers);
	const files = { path: ref('/target'), entries: ref([]), mutating: ref(false) };
	const opened = [];
	const closed = [];
	const owned = ref();
	const operations = app.runWithContext(() =>
		scope.run(() =>
			useFileOperations(
				{
					context,

					get() {
						return owned.value;
					},

					openFileSession(id, connectionId, role) {
						opened.push({ id, connectionId, role });
						owned.value = { connectionId, state: 'opening' };
					},

					async closeSession(id) {
						closed.push(id);
						owned.value = undefined;
					},
				},
				session,
				signal,
				files,
			),
		),
	);
	const entries = paths.map((path) => ({ path }));
	operations.copy(entries, 'copy');
	assert.deepEqual(shared.clipboard.value.paths, paths);
	assert.deepEqual(SendMethodSchema.options, ['auto', 'rsync', 'scp', 'sftp']);
	for (const method of SendMethodSchema.options) {
		operations.open('send', entries);
		operations.state.method = method;
		operations.state.targets = targets.map(({ connectionId }) => connectionId);
		await operations.save();
		const sent = requests.at(-1);
		assert.deepEqual(sent, { batchId: transfers.focusedBatch.value, paths, targets, method });
	}
	assert.equal(requests.length, 4);
	const [first, second] = targets.map(({ connectionId }) => connectionId);
	operations.open('send', entries);
	operations.state.targets = [first, second];
	operations.state.targetDirectories.set(first, '/old-folder');
	await operations.sendDirectory.open(first, '/');
	assert.equal(opened.length, 1);
	assert.equal(opened[0].role, 'destination');
	catalog.value = catalog.value.map((item) => (item.id === first ? { ...item, updatedAt: 1234 } : item));
	assert.deepEqual(operations.state.targets, [second]);
	assert.equal(operations.state.targetDirectories.has(first), false);
	assert.deepEqual(closed, [opened[0].id]);
	assert.equal(operations.sendDirectory.target.value, undefined);
	assert.equal(
		SendFilesSchema.safeParse({ ...requests[0], targets: [{ connectionId: first, destination: '/' }] }).success,
		false,
	);
	assert.equal(new Set(requests.map(({ batchId }) => batchId)).size, 4);
	assert.equal(SendFilesSchema.safeParse({ ...requests[0], method: 'invalid' }).success, false);
	assert.equal(SendFilesSchema.safeParse({ ...requests[0], targets: [targets[0], targets[0]] }).success, false);
});

test('destination browsing never adopts a live file session on connection ID alone', async (t) => {
	const scope = effectScope();
	t.after(() => scope.stop());
	const signal = new AbortController().signal;
	const connectionId = randomUUID();
	const app = createApp({});
	const shared = scope.run(
		() =>
			new WorkspaceFilesState(
				ref([{ id: randomUUID(), connectionId }]),
				ref([{ id: connectionId, type: 'ssh', updatedAt: 12 }]),
			),
	);
	app.provide(workspaceFilesStateKey, shared);
	const opened = [];
	const manager = {
		context: { signal, app: { http: {}, ws: { connect() {} }, log: { report: assert.fail } } },

		get() {},

		openFileSession(id, connection, role) {
			opened.push([connection, role]);
		},
	};
	const transfers = new WorkspaceTransfers(manager.context, signal, shared);
	t.after(() => transfers.dispose());
	app.provide(workspaceTransfersKey, transfers);
	const operations = app.runWithContext(() =>
		scope.run(() =>
			useFileOperations(manager, session, signal, { path: ref('/'), entries: ref([]), mutating: ref(false) }),
		),
	);
	operations.open('send', [{ path: '/synthetic' }]);
	operations.state.targets = [connectionId];
	await operations.sendDirectory.open(connectionId, '/');
	assert.deepEqual(opened, [[connectionId, 'destination']]);
});

test('large batches retain path, mode and archive checks without item caps', () => {
	assert.equal(FileRemoveSchema.parse({ paths }).paths.length, 257);
	assert.equal(FilePermissionsSchema.parse({ paths, mode: 0o644 }).paths.length, 257);
	assert.equal(FileTransferSchema.parse({ sourceSessionId: session, paths, destination: '/' }).paths.length, 257);
	assert.equal(TransferCancelSchema.parse({ ids: Array.from({ length: 129 }, () => randomUUID()) }).ids.length, 129);
	assert.equal(FilePermissionsSchema.safeParse({ paths, mode: 0o10000 }).success, false);
	assert.equal(FileRemoveSchema.safeParse({ paths: [] }).success, false);
	assert.equal(FileRemoveSchema.safeParse({ paths: ['bad\0name'] }).success, false);
	const inputs = Array.from({ length: 100_001 }, (_, index) => ({ name: 'item-' + index, size: 5 * 2 ** 30 }));
	const manifest = treeManifest(treeFromDirectoryInput(inputs));
	assert.equal(FolderUploadManifestSchema.parse(manifest).entries.length, inputs.length);
	assert.equal(
		ArchiveDownloadSelectionSchema.parse({ paths: inputs.map((f) => '/' + f.name) }).paths.length,
		inputs.length,
	);
	assert.throws(() => treeFromDirectoryInput([{ webkitRelativePath: 'root/../file' }]));
});

test('directory pages use canonical paths and entry offsets and stop on cancellation', async () => {
	const signal = new AbortController().signal;
	const calls = [];
	const entry = { name: 'a', path: '/root/a', size: 1, kind: 'file', mode: 0o644, modifiedAt: 0 };
	const cursor = randomUUID();
	const pages = [
		{ path: '/root', entries: [entry], truncated: true, cursor },
		{ path: '/root', entries: [{ ...entry, name: 'b', path: '/root/b' }], truncated: false },
	];
	const http = {
		async json(path, schema) {
			calls.push(path);
			return schema.parse(pages.shift());
		},
	};
	const client = new FileClient({ app: { http } }, signal);
	const directory = await client.directory(session, '.', signal);
	assert.deepEqual(
		directory.entries.map(({ name }) => name),
		['a', 'b'],
	);
	assert.deepEqual(calls, [
		'sessions/' + session + '/directory?path=.&offset=0',
		'sessions/' + session + '/directory?path=%2Froot&offset=1&cursor=' + cursor,
	]);
	pages.push({ path: '/root', entries: [], truncated: true });
	await assert.rejects(client.directory(session, '/root', signal));
	const lifetime = new AbortController();
	const releases = [];
	http.json = async (path, schema, options) => {
		if (options.method === 'DELETE') {
			releases.push(path);
			assert.equal(options.signal?.aborted, undefined);
			return;
		}
		lifetime.abort();
		return { path: '/root', entries: [entry], truncated: true, cursor };
	};
	await assert.rejects(client.directory(session, '/root', lifetime.signal), { name: 'AbortError' });
	assert.deepEqual(releases, ['sessions/' + session + '/directory?cursor=' + cursor]);
});

test('transfer events carry direct methods and omitted ZIP paths cannot trigger a partial retry', async (t) => {
	const signal = new AbortController().signal;
	const requests = [];
	const reports = [];
	let onMessage;
	const context = {
		signal,
		app: {
			ws: {
				connect(path, handlers) {
					assert.equal(path, '/transfers');
					onMessage = handlers.onMessage;
				},
			},
			log: {
				report(entry) {
					reports.push(entry);
				},
			},
			http: {
				async json(path, schema, options) {
					requests.push([path, JSON.parse(options.body)]);
				},
			},
		},
	};
	const shared = new WorkspaceFilesState(
		ref([{ id: session }]),
		computed(() => []),
	);
	t.after(() => shared.dispose());
	const transfers = new WorkspaceTransfers(context, signal, shared);
	t.after(() => transfers.dispose());
	const tasks = Array.from({ length: 129 }, (_, i) => ({
		...task,
		id: randomUUID(),
		method: i % 2 ? 'rsync' : 'scp',
	}));
	const snapshot = TransferEventSchema.parse({ type: 'snapshot', more: false, tasks });

	const receive = (event) => onMessage(null, { data: JSON.stringify(event) });

	receive(snapshot);
	assert.equal(transfers.tasks.value.length, tasks.length);
	await transfers.cancel(snapshot.tasks);
	assert.deepEqual(requests, [['transfers/cancel', { ids: tasks.map(({ id }) => id) }]]);
	const partial = { ...task, pathCount: paths.length, paths: paths.slice(0, 1) };
	const changed = TransferEventSchema.parse({
		type: 'changed',
		tasks: [partial],
		progress: [],
		removed: [],
		directorySessions: [],
	});
	const i18n = {
		t: (key, params) => params.count + ' items',

		n: String,
	};
	assert.equal(transferLabel(changed.tasks[0], i18n), '257 items');
	assert.deepEqual(transferPaths(changed.tasks[0], i18n), { from: '257 items', to: '/' });
	const batchId = randomUUID();
	const mixed = indexTransferTasks([
		{ ...tasks[0], batchId },
		{ ...tasks[1], batchId, method: 'sftp', fallback: true },
	]);
	const [summary] = groupTransferTasks(mixed.active);
	assert.equal(summary.method, undefined);
	assert.equal(summary.fallback, true);
	const route = transferRoute(summary, mixed.membersById.get(batchId), {
		t: (key) => key,

		n: String,
	});
	assert.deepEqual(
		route.receivers.map(({ method }) => method),
		['transferCenter.methods.scp', 'transferCenter.methods.sftp'],
	);
	const relay = TransferEventSchema.parse({
		type: 'snapshot',
		more: false,
		tasks: [{ ...task, method: 'sftp', fallback: true }],
	});
	assert.equal(relay.tasks[0].method, 'sftp');
	assert.equal(relay.tasks[0].fallback, true);
	const failed = TransferEventSchema.parse({
		type: 'snapshot',
		more: false,
		tasks: [
			{
				...task,
				kind: 'compress',
				state: 'failed',
				error: { source: 'file-manager', operation: 'compress', code: 'SSH_TOOLS_ARCHIVE_TOOL_MISSING' },
			},
		],
	});
	for (const language of ['zh', 'en']) {
		const hint = transferIssueReason(failed.tasks[0], { ...i18n, language: ref(language) });
		assert.match(hint, /unzip/);
		assert.match(hint, /GNU tar/);
	}
	receive(failed);
	assert.equal(reports[0].userVisible, false);
	const missing = { ...failed.tasks[0], id: randomUUID() };
	receive({ ...changed, tasks: [missing] });
	receive({ ...changed, tasks: [missing] });
	receive({ ...changed, tasks: [{ ...missing, id: randomUUID(), sessionIds: [randomUUID()] }] });
	assert.deepEqual(
		reports.filter(({ userVisible }) => userVisible).map(({ code }) => code),
		['SSH_TOOLS_ARCHIVE_TOOL_MISSING'],
	);
	assert.equal(transferLabel({ ...partial, kind: 'compress', label: 'all.zip' }, i18n), 'all.zip');
	const archive = { ...partial, kind: 'download', archive: true, state: 'failed', paths: [] };
	assert.equal(transfers.canRetry(archive), false);
	await transfers.retry(archive);
	assert.equal(requests.length, 1);
});

test('transfer failures use localized notices and retain unmapped error codes', () => {
	const i18n = {
		language: ref('zh-CN'),

		t: (key, params) => params?.code ?? key,
	};

	const reason = (code, state = 'failed') => transferIssueReason({ state, error: { code } }, i18n);

	assert.match(reason('WORKSPACE_UPLOAD_TOO_LARGE'), /HTTP 413/);
	assert.match(reason('WORKSPACE_SESSION_DISCONNECTED'), /重新连接/);
	assert.equal(reason('UNMAPPED_FAILURE'), 'UNMAPPED_FAILURE');
	assert.equal(reason('UNMAPPED_FAILURE', 'unknown'), 'transferCenter.unknown');
});

test('text previews accept 16 MiB and enforce both declared and streamed lengths', async () => {
	const limit = 16 * 1024 * 1024;
	for (const name of ['notes', 'file.txt', 'file.js', 'file.md', 'file.csv', 'file.tsv', 'file.gbk'])
		assert.equal(previewFormat(name).maxBytes, limit);
	const signal = new AbortController().signal;
	const responses = [];
	const client = {
		async binary() {
			return responses.shift();
		},
	};
	const file = new WorkspacePreviewFile(
		client,
		new PreviewSession(signal),
		{},
		session,
		'server',
		{ path: '/notes', name: 'notes', size: limit },
		'reuse',
	);
	for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
		await assert.rejects(file.read(invalid, signal), RangeError);
	const bytes = new Uint8Array(limit);
	bytes[limit - 1] = 97;
	responses.push(new Response(bytes, { headers: { 'content-length': String(limit) } }));
	const read = new Uint8Array(await file.read(limit, signal));
	assert.equal(read.length, limit);
	assert.equal(read.at(-1), 97);
	responses.push(new Response(null, { headers: { 'content-length': String(limit + 1) } }));
	await assert.rejects(file.read(limit, signal), /WORKSPACE_PREVIEW_TOO_LARGE/);
	let canceled = false;
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(4));
			controller.enqueue(new Uint8Array(1));
		},

		cancel() {
			canceled = true;
		},
	});
	responses.push(new Response(stream, { headers: { 'content-length': '4' } }));
	await assert.rejects(file.read(4, signal), /WORKSPACE_PREVIEW_TOO_LARGE/);
	assert.equal(canceled, true);
	responses.push(new Response('x', { headers: { 'content-length': '2' } }));
	await assert.rejects(file.read(limit, signal), /WORKSPACE_TRANSFER_SIZE_MISMATCH/);
	responses.push(new Response(null, { headers: { 'content-length': '0' } }));
	assert.equal((await file.read(limit, signal)).byteLength, 0);
});

for (const update of ['canceled', 'removed']) {
	test(`a remote ${update} update releases the local upload conflict and prevents resubmission`, async (t) => {
		const signal = new AbortController().signal;
		let socket;
		let requests = 0;
		const context = {
			signal,
			app: {
				http: {
					queue() {
						return this;
					},

					async upload() {
						requests++;
						throw { code: 'WORKSPACE_FILE_EXISTS' };
					},
				},
				ws: {
					connect(_path, handlers) {
						socket = handlers;
					},
				},
				log: { report: assert.fail },
			},
		};
		const transfers = new WorkspaceTransfers(context, signal, { sessions: ref([]) });
		t.after(() => transfers.dispose());
		socket.onConnected();
		transfers.upload(session, '/', [new File(['hello'], 'note.txt')]);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(transfers.uploadConflicts.value.length, 1);
		const task = transfers.tasks.value[0];
		const data = JSON.stringify({
			type: 'changed',
			tasks: update === 'removed' ? [] : [{ ...task, state: 'canceled' }],
			removed: update === 'removed' ? [task.id] : [],
			progress: [],
			directorySessions: [],
		});
		socket.onMessage(null, { data });
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(transfers.uploadConflicts.value.length, 0);
		transfers.resolveUploadConflict(task.id, 'overwrite', false);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(requests, 1);
		assert.equal(transfers.tasks.value[0]?.state, update === 'removed' ? undefined : 'canceled');
	});
}

test('progress updates keep unrelated history, active batches and cancel targets intact', async (t) => {
	const signal = new AbortController().signal;
	let socket;
	const calls = [];
	const context = {
		signal,
		app: {
			ws: {
				connect(_path, handlers) {
					socket = handlers;
				},
			},
			log: { report: assert.fail },
			http: {
				async json(path, _schema, options) {
					calls.push([path, JSON.parse(options.body)]);
				},
			},
		},
	};
	const shared = new WorkspaceFilesState(
		ref([]),
		computed(() => []),
	);
	t.after(() => shared.dispose());
	const transfers = new WorkspaceTransfers(context, signal, shared);
	t.after(() => transfers.dispose());

	const receive = (event) => socket.onMessage(null, { data: JSON.stringify(event) });

	const delta = { type: 'changed', tasks: [], progress: [], removed: [], directorySessions: [] };
	const previous = Array.from({ length: 1000 }, (_, i) => ({
		...task,
		id: randomUUID(),
		state: 'completed',
		updatedAt: i,
		paths: ['/done'],
	}));
	const batchId = randomUUID();
	const running = {
		...task,
		id: randomUUID(),
		batchId,
		state: 'transferring',
		totalBytes: 12,
		fileProgress: { 0: 45 },
	};
	const finished = { ...running, id: randomUUID(), state: 'completed', bytes: 12 };
	socket.onConnected();
	receive({ type: 'snapshot', tasks: [...previous, finished, running], more: false });
	const history = transfers.history.value;
	const batches = transfers.batches.value;
	const active = transfers.active.value;
	const [row] = active;
	assert.equal(history.length, 1000);
	assert.equal(transfers.activeGroups.value[0].bytes, 12);
	for (let i = 1; i <= 10; i++) {
		const progress = {
			id: running.id,
			bytes: i,
			totalBytes: 12,
			completedItems: 0,
			totalItems: 2,
			currentFile: 'a',
			speed: i,
			updatedAt: 1000 + i,
			fileProgress: { 1: i },
		};
		receive({ ...delta, progress: [progress, { ...progress, id: previous[0].id }] });
		assert.equal(transfers.history.value, history);
		assert.equal(transfers.batches.value, batches);
		assert.equal(transfers.active.value, active);
		assert.equal(transfers.activeGroups.value[0].bytes, 12 + i);
		assert.equal(row.bytes, i);
	}
	assert.equal(previous[0].bytes, 0);
	assert.equal(transfers.tasks.value[0].bytes, 0);
	assert.deepEqual(row.fileProgress, { 0: 45, 1: 10 });
	assert.deepEqual(calls, []);
	await transfers.cancel([row]);
	assert.deepEqual(calls, [['transfers/cancel', { ids: [running.id] }]]);
	receive({ ...delta, tasks: [{ ...running, bytes: 10, state: 'canceled', updatedAt: 2000 }] });
	assert.equal(transfers.activeGroups.value.length, 0);
	assert.equal(transfers.history.value.length, 1001);
	assert.equal(transfers.history.value[0].state, 'canceled');
	assert.equal(transfers.history.value[0].bytes, 22);
	await transfers.cancel([row]);
	assert.equal(calls.length, 1);
	socket.onDisconnected();
	socket.onConnected();
	receive({ type: 'snapshot', tasks: [previous[0]], more: true });
	assert.equal(transfers.history.value.length, 1001);
	receive({ type: 'snapshot', tasks: [running], more: false });
	assert.equal(transfers.history.value.length, 1);
	assert.equal(transfers.active.value[0].bytes, 0);
	receive({ ...delta, removed: [running.id] });
	assert.equal(transfers.active.value.length, 0);
});

function mockQueue(concurrency) {
	const requests = new PQueue({ concurrency });
	return {
		upload: (path, options) =>
			requests.add(
				async () => {
					await this.binary(path, options);
					return 204;
				},
				{ signal: options.signal },
			),
	};
}

test('default uploads keep medium files on one stream and slice large files without buffering them', async () => {
	const { UploadQueue } = await import('../src/browser/transfers/upload-queue.ts');
	const queue = new UploadQueue();
	const calls = [];
	const client = {
		queue: mockQueue,

		async binary(path, { body }) {
			calls.push({ path, size: body?.size });
		},
	};

	const send = (size) =>
		queue.send(
			client,
			'session',
			{
				size,

				slice: (start, end) => ({ size: Math.min(end, size) - start }),
			},
			() => new URLSearchParams({ taskId: 'example', size: String(size) }),
			new AbortController().signal,
		);

	await send((256 << 20) - 1);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].size, (256 << 20) - 1);
	calls.length = 0;
	await send((256 << 20) + 1);
	assert.equal(new URLSearchParams(calls[0].path.split('?')[1]).get('partSize'), String(32 << 20));
	assert.equal(calls.filter((c) => c.size === 32 << 20).length, 8);
	assert.equal(calls.find((c) => c.path.endsWith('/parts/8')).size, 1);
	assert.equal(calls.at(-1).path, 'sessions/session/uploads/example/complete');
});

test('only confirmed writes drive upload percent even after the browser sends the whole file', () => {
	const upload = { ...task, kind: 'upload', state: 'transferring', totalBytes: 400 << 20 };
	const i18n = { t: String, n: String };
	const first = transferReadout(upload, i18n, upload.totalBytes);
	assert.equal(first.local, '400 MB');
	assert.equal(first.percent, 0);
	assert.equal(first.amount, '0 / 400 MB');
	assert.equal(transferReadout({ ...upload, bytes: 1 << 20 }, i18n).percent, 0.2);
	assert.equal(transferReadout({ ...upload, bytes: upload.totalBytes }, i18n).percent, 99.9);
	assert.equal(transferReadout({ ...upload, state: 'failed' }, i18n, 123).local, undefined);
});

test('out-of-order multipart progress accumulates only new bytes from each request', async () => {
	const { UploadQueue } = await import('../src/browser/transfers/upload-queue.ts');
	const queue = new UploadQueue({ threshold: 1, concurrency: 2, partSize: 65536 });
	const updates = [];
	const part = Promise.withResolvers();
	const client = {
		queue: mockQueue,

		async binary(path, { onProgress }) {
			onProgress(0);
			if (path.endsWith('/parts/0')) {
				onProgress(512);
				await part.promise;
				onProgress(65536);
			} else if (path.endsWith('/parts/1')) {
				onProgress(1);
				onProgress(1);
				part.resolve();
			}
		},
	};
	await queue.send(
		client,
		'session',
		new File([new Uint8Array(65537)], 'test'),
		() => new URLSearchParams({ taskId: 'one' }),
		new AbortController().signal,
		(value) => updates.push(value),
	);
	assert.deepEqual([...new Set(updates)], [0, 512, 513, 65537]);
	assert.equal(updates.at(-1), 65537);
});

test('multiple files and shuffled parts share the same request budget and publish only after acknowledgements', async () => {
	const { UploadQueue } = await import('../src/browser/transfers/upload-queue.ts');
	const partSize = 65536;
	const queue = new UploadQueue({ threshold: 1, concurrency: 3, partSize });
	let live = 0;
	let peak = 0;
	let simultaneousParts = 0;
	let parts = 0;
	const events = [];
	const client = {
		queue: mockQueue,

		async binary(path, { body, method }) {
			const isPart = method === 'PUT';
			peak = Math.max(peak, ++live);
			if (isPart) simultaneousParts = Math.max(simultaneousParts, ++parts);
			if (isPart) assert.equal(body.size, path.endsWith('/2') ? 1 : partSize);
			await new Promise((resolve) => setImmediate(resolve));
			events.push(path);
			if (isPart) parts--;
			live--;
		},
	};
	const signal = new AbortController().signal;
	await Promise.all(
		['one', 'two', 'three', 'four'].map((taskId) =>
			queue.send(
				client,
				'session',
				new File([new Uint8Array(partSize * 2 + 1)], 'file'),
				() => new URLSearchParams({ taskId }),
				signal,
			),
		),
	);
	assert.equal(peak, 3);
	assert.equal(simultaneousParts, 3);
	for (const id of ['one', 'two', 'three', 'four']) {
		const path = 'sessions/session/uploads/' + id;
		assert.equal(events.filter((item) => item.startsWith(path + '/parts/')).length, 3);
		assert.equal(events.filter((item) => item.startsWith(path + '/')).at(-1), path + '/complete');
	}
});

test('a late multipart publication conflict keeps the task available for overwrite', async () => {
	const { UploadQueue } = await import('../src/browser/transfers/upload-queue.ts');
	const queue = new UploadQueue({ threshold: 1, concurrency: 2, partSize: 65536 });
	const conflict = { code: 'WORKSPACE_FILE_EXISTS' };
	let attempts = 0;
	let canceled = false;
	const client = {
		queue: mockQueue,

		async binary(path) {
			if (path.endsWith('/complete') && ++attempts === 1) throw conflict;
		},

		async discardUpload() {
			canceled = true;
		},
	};
	const file = new File([new Uint8Array(131072)], 'file');

	const send = (overwrite) =>
		queue.send(
			client,
			'session',
			file,
			() => new URLSearchParams({ taskId: 'task', overwrite: String(overwrite) }),
			new AbortController().signal,
		);

	await assert.rejects(send(false), conflict);
	assert.equal(canceled, false);
	await send(true);
	assert.equal(attempts, 2);
});

test('skip remaining conflicts is limited to one batch and blocked same-path files keep their order', async (t) => {
	const signal = new AbortController().signal;
	const calls = [];
	const http = {
		queue() {
			return this;
		},

		async upload(path) {
			calls.push(new URLSearchParams(path.split('?')[1]).get('path'));
			throw { code: 'WORKSPACE_FILE_EXISTS' };
		},

		async json(path) {
			assert.ok(path.endsWith('/skip'));
			calls.push('skip');
		},
	};
	const ctx = { signal, app: { http, ws: { connect() {} }, log: { report: assert.fail } } };
	const transfers = new WorkspaceTransfers(ctx, signal, { sessions: ref([]) });
	t.after(() => transfers.dispose());
	const file = new File(['copy'], 'repeat.txt');
	transfers.upload(session, '/', [file, file, new File(['other'], 'other.txt')]);
	transfers.upload(session, '/', [file]);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(calls, ['/repeat.txt', '/other.txt']);
	assert.equal(transfers.uploadConflicts.value.length, 2);
	transfers.resolveUploadConflict(transfers.uploadConflicts.value[0].id, 'skip', true);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(calls, ['/repeat.txt', '/other.txt', 'skip', 'skip', '/repeat.txt', 'skip', '/repeat.txt']);
	assert.equal(transfers.history.value[0].state, 'skipped');
	assert.equal(transfers.uploadConflicts.value.length, 1);
	assert.equal(transfers.uploadConflicts.value[0].id, transfers.active.value[0].id);
	assert.equal(transfers.uploadConflicts.value[0].batch.id, transfers.focusedBatch.value);
});

for (const decision of ['skip', 'overwrite']) {
	for (const applied of [false, true]) {
		test(`lost ${decision} ${applied ? 'response' : 'request'} with the transfer socket still online`, async (t) => {
			const signal = new AbortController().signal;
			const reports = [];
			let socket;
			let attempts = 0;
			let checks = 0;
			let task;

			const fail = () => {
				attempts++;
				throw new TypeError('connection lost');
			};

			const http = {
				queue() {
					return this;
				},

				async upload(path) {
					if (new URLSearchParams(path.split('?')[1]).get('overwrite') === 'true') return fail();
					throw { code: 'WORKSPACE_FILE_EXISTS' };
				},

				async json(path, schema, { method }) {
					if (path.endsWith('/skip')) return fail();
					assert.equal(path, 'transfers/' + task.id);
					assert.equal(method, 'GET');
					checks++;
					const done = decision === 'skip' ? 'skipped' : 'completed';
					return schema.parse({ ...task, state: applied ? done : 'conflict' });
				},
			};
			const ctx = {
				signal,
				app: {
					http,
					ws: {
						connect(_path, handlers) {
							socket = handlers;
						},
					},
					log: {
						report({ code }) {
							reports.push(code);
						},
					},
				},
			};
			const transfers = new WorkspaceTransfers(ctx, signal, {
				sessions: ref([]),

				changed() {},
			});
			t.after(() => transfers.dispose());
			socket.onConnected();
			transfers.upload(session, '/', [new File(['hello'], 'note.txt')]);
			assert.equal(transfers.open.value, true);
			assert.equal(transfers.focusedBatch.value, transfers.tasks.value[0].batchId);
			await new Promise((resolve) => setImmediate(resolve));
			task = transfers.tasks.value[0];
			assert.equal(task.state, 'conflict');
			socket.onMessage(null, { data: JSON.stringify({ type: 'snapshot', tasks: [task], more: false }) });
			transfers.resolveUploadConflict(task.id, decision, true);
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(checks, 1);
			assert.equal(attempts, 1);
			if (applied) {
				assert.equal(transfers.uploadConflicts.value.length, 0);
				assert.equal(transfers.history.value[0].state, decision === 'skip' ? 'skipped' : 'completed');
				assert.deepEqual(reports, []);
			} else {
				assert.equal(transfers.uploadConflicts.value[0].id, task.id);
				assert.equal(transfers.active.value[0].state, 'conflict');
				assert.equal(reports.length, 1);
			}
		});
	}
}

test('a lost initial conflict response restores the decision from the server without resending the file', async (t) => {
	const signal = new AbortController().signal;
	let calls = 0;
	const http = {
		queue() {
			return this;
		},

		async upload() {
			calls++;
			throw new TypeError('lost conflict reply');
		},

		async json(_path, schema) {
			return schema.parse({ ...transfers.tasks.value[0], state: 'conflict' });
		},
	};
	const ctx = { signal, app: { http, ws: { connect() {} }, log: { report() {} } } };
	const transfers = new WorkspaceTransfers(ctx, signal, { sessions: ref([]) });
	t.after(() => transfers.dispose());
	transfers.upload(session, '/', []);
	assert.equal(transfers.open.value, false);
	transfers.upload(session, '/', [new File(['txt'], 'lost.txt')]);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls, 1);
	assert.equal(transfers.uploadConflicts.value[0].label, 'lost.txt');
});

test('lost multipart initialization releases just that stage even if cleanup also fails', async () => {
	const { UploadQueue } = await import('../src/browser/transfers/upload-queue.ts');
	const queue = new UploadQueue({ threshold: 1, concurrency: 2, partSize: 65536 });
	const failure = new TypeError('lost initialization reply');
	const calls = [];
	const client = {
		queue: mockQueue,

		async binary(path) {
			calls.push(path.split('?')[0]);
			throw failure;
		},

		async discardUpload(path, reason) {
			calls.push([path, reason]);
			throw new TypeError('cleanup offline');
		},
	};
	await assert.rejects(
		queue.send(
			client,
			'session',
			new File([new Uint8Array(131072)], 'file'),
			() => new URLSearchParams({ taskId: 'task' }),
			new AbortController().signal,
		),
		failure,
	);
	assert.deepEqual(calls, [
		'sessions/session/uploads',
		['sessions/session/uploads/task', 'WORKSPACE_UPLOAD_INTERRUPTED'],
	]);
});

test('a rejected initialization cannot discard a pre-existing multipart task', async () => {
	const { UploadQueue } = await import('../src/browser/transfers/upload-queue.ts');
	const { PluginHttpError } = await import('nexus-terminal/browser');
	const queue = new UploadQueue({ threshold: 1, concurrency: 2, partSize: 65536 });
	const failure = new PluginHttpError(409, 'WORKSPACE_CONFLICT');
	const client = {
		queue: mockQueue,

		async binary() {
			throw failure;
		},

		discardUpload: assert.fail,
	};
	await assert.rejects(
		queue.send(
			client,
			'session',
			new File([new Uint8Array(131072)], 'file'),
			() => new URLSearchParams({ taskId: 'task' }),
			new AbortController().signal,
		),
		failure,
	);
});

test('a failed part aborts siblings and cancels the stage without publishing', async () => {
	const { UploadQueue } = await import('../src/browser/transfers/upload-queue.ts');
	const queue = new UploadQueue({ threshold: 1, concurrency: 2, partSize: 65536 });
	const failure = new Error('remote');
	const calls = [];
	const client = {
		queue: mockQueue,

		async binary(path, { signal }) {
			if (path.includes('?')) return;
			if (path.endsWith('/0')) throw failure;
			if (path.endsWith('/1'))
				return new Promise((_, reject) =>
					signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
				);
			assert.fail(path);
		},

		async discardUpload(...args) {
			calls.push(args);
		},
	};
	await assert.rejects(
		queue.send(
			client,
			'session',
			new File([new Uint8Array(131072)], 'file'),
			() => new URLSearchParams({ taskId: 'task' }),
			new AbortController().signal,
		),
		failure,
	);
	assert.deepEqual(calls, [['sessions/session/uploads/task', 'WORKSPACE_UPLOAD_INTERRUPTED']]);
});

test('a structured 413 is recorded before a pending sibling can report a generic interruption', async () => {
	const { UploadQueue } = await import('../src/browser/transfers/upload-queue.ts');
	const { PluginHttpError } = await import('nexus-terminal/browser');
	const queue = new UploadQueue({ threshold: 1, concurrency: 2, partSize: 65536 });
	const events = [];
	const ready = Promise.withResolvers();
	const client = {
		queue: mockQueue,

		async binary(path, { signal }) {
			if (path.endsWith('/0')) {
				await ready.promise;
				throw new PluginHttpError(413, 'HTTP_PAYLOAD_TOO_LARGE');
			}
			if (path.endsWith('/1')) {
				ready.resolve();
				return new Promise((_, reject) =>
					signal.addEventListener(
						'abort',
						() => {
							events.push('interrupted');
							reject(signal.reason);
						},
						{ once: true },
					),
				);
			}
		},

		async discardUpload(_path, reason) {
			await Promise.resolve();
			events.push(reason);
		},
	};
	await assert.rejects(
		queue.send(
			client,
			'session',
			new File([new Uint8Array(131072)], 'data'),
			() => new URLSearchParams({ taskId: 'task' }),
			new AbortController().signal,
		),
		{ status: 413, code: 'WORKSPACE_UPLOAD_TOO_LARGE' },
	);
	assert.deepEqual(events, ['WORKSPACE_UPLOAD_TOO_LARGE', 'interrupted']);
});

test('multipart proxy errors keep a safe reason when releasing an unpublished stage', async () => {
	const { UploadQueue } = await import('../src/browser/transfers/upload-queue.ts');
	const { PluginHttpError } = await import('nexus-terminal/browser');
	for (const [status, code] of [
		[413, 'WORKSPACE_UPLOAD_TOO_LARGE'],
		[504, 'WORKSPACE_UPLOAD_TIMEOUT'],
		[502, 'WORKSPACE_UPLOAD_HTTP_FAILED'],
	]) {
		const calls = [];
		const client = {
			queue: mockQueue,

			async binary(path) {
				if (path.includes('/parts/')) throw new PluginHttpError(status, 'PLUGIN_HTTP_REQUEST_FAILED');
			},

			async discardUpload(...args) {
				calls.push(args);
			},
		};
		const queue = new UploadQueue({ threshold: 1, concurrency: 1, partSize: 65536 });
		await assert.rejects(
			queue.send(
				client,
				'session',
				new File([new Uint8Array(65537)], 'data'),
				() => new URLSearchParams({ taskId: 'task' }),
				new AbortController().signal,
			),
			{ code, status },
		);
		assert.deepEqual(calls, [['sessions/session/uploads/task', code]]);
	}
});

test('ordinary uploads share the network queue and wait for the previous file at the same path', async (t) => {
	const signal = new AbortController().signal;
	const sent = [];
	const first = Promise.withResolvers();
	let queues = 0;
	const ctx = {
		signal,
		app: {
			http: {
				async json(path) {
					assert.equal(path, 'transfers/cancel');
				},

				queue({ concurrency }) {
					assert.equal(concurrency, 3);
					queues++;
					return {
						async upload(url, { body, onProgress }) {
							onProgress(0);
							onProgress(body.size);
							assert.equal(new URLSearchParams(url.split('?')[1]).has('partSize'), false);
							const text = await body.text();
							sent.push(text);
							if (text === 'first') await first.promise;
							return 204;
						},
					};
				},
			},
			ws: { connect() {} },
			log: { report: assert.fail },
		},
	};
	const shared = new WorkspaceFilesState(
		ref([]),
		computed(() => []),
	);
	t.after(() => shared.dispose());
	const transfers = new WorkspaceTransfers(ctx, signal, shared);
	t.after(() => transfers.dispose());
	transfers.upload(session, '/', [
		new File(['first'], 'same'),
		new File(['cancel'], 'same'),
		new File(['second'], 'same'),
		new File(['third'], 'other'),
	]);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(sent, ['first', 'third']);
	assert.deepEqual(
		transfers.tasks.value.slice(0, 3).map((task) => task.state),
		['transferring', 'queued', 'queued'],
	);
	assert.equal(transfers.sentBytes([transfers.tasks.value[0]]), 5);
	assert.equal(transfers.tasks.value[0].bytes, 0);
	// Cancel the middle entry without letting the following one overtake the first.
	const waiting = transfers.tasks.value[1];
	await transfers.cancel([waiting]);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(waiting.state, 'canceled');
	assert.deepEqual(sent, ['first', 'third']);
	first.resolve();
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(sent, ['first', 'third', 'second']);
	assert.equal(queues, 1);
});
