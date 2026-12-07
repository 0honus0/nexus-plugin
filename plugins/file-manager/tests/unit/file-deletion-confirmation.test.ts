import { effectScope, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import type { PluginContextApi } from 'nexus-terminal/browser';
import { FileEntrySchema } from '../../src/shared/workspace-file-types';
import { workspaceFileBatchLimit } from '../../src/shared/workspace-file-operation-types';
import { useFileOperations } from '../../src/browser/files/use-file-operations';

const { request, report, notice, copy, changed, clipboard, consumed } = vi.hoisted(() => ({
	request: vi.fn(),
	report: vi.fn(),
	notice: vi.fn(),
	copy: vi.fn(),
	changed: vi.fn(),
	clipboard: {
		value: undefined as
			undefined | { sourceSessionId: string; paths: string[]; operation: 'copy' | 'cut'; generation: string },
	},
	consumed: vi.fn(),
}));
vi.mock('../../src/browser/workspace-client', () => ({
	WorkspaceClient: class {
		request = request;
		report = report;
	},
}));
vi.mock('../../src/browser/files/workspace-files-state', () => ({
	useWorkspaceFilesState: () => ({
		sessions: { value: [] },
		connections: { value: [] },
		changed,
		clipboard,
		copy,
		consumed,
	}),
}));

afterEach(() => {
	vi.resetAllMocks();
	clipboard.value = undefined;
});

const file = FileEntrySchema.parse({
	name: 'note.txt',
	path: '/note.txt',
	kind: 'file',
	size: 1,
	modifiedAt: 0,
	mode: 0o644,
});
const folder = FileEntrySchema.parse({ ...file, name: 'folder', path: '/folder', kind: 'directory' });
const batch = Array.from({ length: workspaceFileBatchLimit }, (_, index) => ({
	...file,
	name: 'note-' + index,
	path: '/note-' + index,
}));

function setup(confirm?: () => boolean) {
	request.mockResolvedValue(undefined);
	const scope = effectScope();
	const files = { path: ref('/'), entries: ref([file]), mutating: ref(false), load: vi.fn() };
	const manager = {
		context: { app: { log: { report: notice } } } as unknown as PluginContextApi,
		get: vi.fn(),
		openSession: vi.fn(),
		closeSession: vi.fn(),
		retry: vi.fn(),
		confirm: vi.fn(),
	};
	const operations = scope.run(() =>
		useFileOperations(manager, 'session', new AbortController().signal, files, confirm),
	)!;
	return { operations, files, scope };
}

it('keeps create open and reports a duplicate from the complete directory', async () => {
	const { operations, scope } = setup();
	try {
		operations.open('file', []);
		operations.state.name = file.name;
		await operations.save();
		expect(operations.state.kind).toBe('file');
		expect(report).toHaveBeenCalledWith(expect.objectContaining({ code: 'WORKSPACE_FILE_EXISTS' }));
		expect(request).not.toHaveBeenCalled();
	} finally {
		scope.stop();
	}
});

it.each([[file], [folder], [file, folder]])(
	'requires confirmation by default before deleting %j',
	async (...entries) => {
		const { operations, scope } = setup();
		try {
			await operations.open('remove', entries);
			expect(operations.state.kind).toBe('remove');
			expect(request).not.toHaveBeenCalled();
			operations.close();
			expect(request).not.toHaveBeenCalled();
			await operations.open('remove', entries);
			await operations.save();
			expect(request).toHaveBeenCalledExactlyOnceWith('sessions/session/files/remove', 'POST', {
				paths: entries.map((entry) => entry.path),
			});
			expect(changed).toHaveBeenCalledTimes(1);
		} finally {
			scope.stop();
		}
	},
);

it.each([[file], [folder], [file, folder]])(
	'deletes without opening a dialog when disabled: %j',
	async (...entries) => {
		const { operations, scope } = setup(() => false);
		try {
			const pending = operations.open('remove', entries);
			expect(operations.state.kind).toBeUndefined();
			await pending;
			expect(request).toHaveBeenCalledExactlyOnceWith('sessions/session/files/remove', 'POST', {
				paths: entries.map((entry) => entry.path),
			});
			expect(changed).toHaveBeenCalledTimes(1);
		} finally {
			scope.stop();
		}
	},
);

it('reads the current preference for each operation and still confirms non-deletion operations', async () => {
	const confirmation = ref(true);
	const { operations, scope } = setup(() => confirmation.value);
	try {
		operations.open('remove', [file]);
		expect(request).not.toHaveBeenCalled();
		operations.close();
		confirmation.value = false;
		await operations.open('remove', [file]);
		expect(request).toHaveBeenCalledTimes(1);
		confirmation.value = true;
		operations.open('remove', [folder]);
		expect(operations.state.kind).toBe('remove');
		expect(request).toHaveBeenCalledTimes(1);
		operations.close();
		confirmation.value = false;
		operations.open('rename', [file]);
		expect(operations.state.kind).toBe('rename');
		expect(request).toHaveBeenCalledTimes(1);
	} finally {
		scope.stop();
	}
});

it('blocks duplicate direct deletions and reconciles a failed deletion without opening a dialog', async () => {
	let reject!: (cause: unknown) => void;
	request.mockImplementationOnce(
		() =>
			new Promise((_resolve, fail) => {
				reject = fail;
			}),
	);
	const { operations, files, scope } = setup(() => false);
	try {
		const selection = [file];
		const pending = operations.open('remove', selection);
		selection.splice(0, 1, folder);
		expect(files.mutating.value).toBe(true);
		operations.open('remove', [folder]);
		expect(request).toHaveBeenCalledTimes(1);
		expect(request.mock.calls[0][2]).toEqual({ paths: ['/note.txt'] });
		const error = { code: 'SFTP_PERMISSION_DENIED' };
		reject(error);
		await pending;
		expect(report).toHaveBeenCalledWith(error);
		expect(files.mutating.value).toBe(false);
		expect(operations.state.kind).toBeUndefined();
		expect(changed).toHaveBeenCalledOnce();
	} finally {
		scope.stop();
	}
});

it('does not delete an empty selection', async () => {
	const { operations, scope } = setup(() => false);
	try {
		await operations.open('remove', []);
		expect(request).not.toHaveBeenCalled();
		expect(operations.state.kind).toBeUndefined();
	} finally {
		scope.stop();
	}
});

it.each(['remove', 'permissions', 'compress', 'send'] as const)(
	'reports an oversized %s selection before opening a dialog or submitting',
	async (operation) => {
		const { operations, scope } = setup(() => false);
		try {
			await operations.open(operation, [...batch, folder]);
			expect(operations.state.kind).toBeUndefined();
			expect(request).not.toHaveBeenCalled();
			expect(notice).toHaveBeenCalledExactlyOnceWith({
				level: 'warn',
				code: 'WORKSPACE_FILE_BATCH_LIMIT',
				params: { limit: 256 },
				userVisible: true,
			});
		} finally {
			scope.stop();
		}
	},
);

it('keeps copy, cut, paste and deletion usable at exactly 256 items', async () => {
	const { operations, scope } = setup(() => false);
	const paths = batch.map(({ path }) => path);
	try {
		operations.copy([...batch, folder], 'copy');
		operations.copy([...batch, folder], 'cut');
		expect(copy).not.toHaveBeenCalled();
		clipboard.value = {
			sourceSessionId: 'source',
			paths: [...paths, folder.path],
			operation: 'cut',
			generation: 'clipboard-1',
		};
		await operations.paste('/target');
		expect(request).not.toHaveBeenCalled();
		expect(consumed).not.toHaveBeenCalled();
		expect(notice).toHaveBeenCalledTimes(3);

		operations.copy(batch, 'copy');
		operations.copy(batch, 'cut');
		expect(copy.mock.calls).toEqual([
			['session', paths, 'copy'],
			['session', paths, 'cut'],
		]);
		clipboard.value.paths = paths;
		await operations.paste('/target');
		await operations.open('remove', batch);
		expect(request.mock.calls[0]?.[2]).toMatchObject({ paths, move: true });
		expect(request.mock.calls[1]).toEqual(['sessions/session/files/remove', 'POST', { paths }]);
		expect(notice).toHaveBeenCalledTimes(3);
	} finally {
		scope.stop();
	}
});

it('recognizes the host HTTP error code and only replaces an existing destination after confirmation', async () => {
	const { operations, scope } = setup();
	try {
		clipboard.value = {
			sourceSessionId: 'source',
			paths: ['/note.txt'],
			operation: 'copy',
			generation: 'clipboard-1',
		};
		const conflict = Object.assign(new Error('WORKSPACE_FILE_EXISTS'), {
			name: 'PluginHttpError',
			status: 409,
			code: 'WORKSPACE_FILE_EXISTS',
		});
		request.mockRejectedValueOnce(conflict);
		await operations.paste('/target');
		expect(operations.state.overwrite).toBe(true);
		expect(request).toHaveBeenCalledTimes(1);
		expect(report).not.toHaveBeenCalled();
		expect(changed).not.toHaveBeenCalled();
		expect(consumed).not.toHaveBeenCalled();
		operations.close();
		expect(operations.state.overwrite).toBe(false);
		expect(request).toHaveBeenCalledTimes(1);

		request.mockRejectedValueOnce(conflict);
		await operations.paste('/target');
		await operations.confirmOverwrite();
		expect(request).toHaveBeenCalledTimes(3);
		expect(request.mock.calls[2]?.[2]).toMatchObject({
			sourceSessionId: 'source',
			paths: ['/note.txt'],
			destination: '/target',
			overwrite: true,
		});
		expect(operations.state.overwrite).toBe(false);
		expect(changed).not.toHaveBeenCalled();
	} finally {
		scope.stop();
	}
});

it('keeps the current directory listing when a drag-and-drop move is accepted', async () => {
	const { operations, files, scope } = setup();
	try {
		await operations.move([file.path], '/target');
		expect(request.mock.calls[0]?.[2]).toMatchObject({ paths: [file.path], destination: '/target', move: true });
		expect(files.mutating.value).toBe(false);
		expect(changed).not.toHaveBeenCalled();
	} finally {
		scope.stop();
	}
});

it.each(['remove', 'permissions'] as const)('reconciles the list after a partial %s failure', async (operation) => {
	const { operations, scope } = setup();
	const failure = new Error('Batch did not finish');
	try {
		await operations.open(operation, [file, folder]);
		request.mockRejectedValueOnce(failure);
		await operations.save();
		expect(report).toHaveBeenCalledExactlyOnceWith(failure);
		expect(changed).toHaveBeenCalledOnce();
	} finally {
		scope.stop();
	}
});

it('requires explicit opt-in on each archive extraction and clears canceled password drafts', async () => {
	const { operations, scope } = setup();
	try {
		const archive = { ...file, name: 'archive.zip', path: '/archive.zip' };
		operations.open('extract', [archive], '/target', 'zip');
		expect(operations.state.replaceExisting).toBe(false);
		operations.state.password = 'fixture';
		operations.close();
		expect(operations.state.password).toBe('');
		operations.open('extract', [archive], '/target', 'zip');
		await operations.save();
		expect(request.mock.calls[0]?.[2]).toMatchObject({ overwrite: false, destination: '/target' });
		operations.open('extract', [archive], '/target', 'zip');
		operations.state.replaceExisting = true;
		await operations.save();
		expect(request.mock.calls[1]?.[2]).toMatchObject({ overwrite: true, destination: '/target' });
		operations.open('extract', [archive], '/target', 'zip');
		expect(operations.state.replaceExisting).toBe(false);
	} finally {
		scope.stop();
	}
});

it('ignores an old directory picker response after canceling and reopening the file dialog', async () => {
	const { operations, scope } = setup();
	try {
		const archive = { ...file, name: 'archive.zip', path: '/archive.zip' };
		const old = Promise.withResolvers<unknown>();
		request.mockReturnValueOnce(old.promise);
		operations.open('extract', [archive], '/old', 'zip');
		const pending = operations.browse();
		expect(operations.state.reading).toBe(true);
		operations.close();
		operations.open('extract', [archive], '/new', 'zip');
		request.mockResolvedValueOnce({ path: '/new', entries: [] });
		await operations.browse();
		expect(operations.state.destination).toBe('/new');
		expect(operations.state.browsing).toBe(true);
		old.resolve({ path: '/old', entries: [folder] });
		await pending;
		expect(operations.state.destination).toBe('/new');
		expect(operations.state.directories).toEqual([]);
		expect(operations.state.reading).toBe(false);
	} finally {
		scope.stop();
	}
});

it('does not overwrite a manually edited destination with a delayed directory picker result', async () => {
	const { operations, scope } = setup();
	try {
		const archive = { ...file, name: 'archive.zip', path: '/archive.zip' };
		const old = Promise.withResolvers<unknown>();
		request.mockReturnValueOnce(old.promise);
		operations.open('extract', [archive], '/old', 'zip');
		const pending = operations.browse();
		operations.state.destination = '/typed';
		old.resolve({ path: '/old', entries: [folder] });
		await pending;
		expect(operations.state.destination).toBe('/typed');
		expect(operations.state.browsing).toBe(false);
		expect(operations.state.reading).toBe(false);
	} finally {
		scope.stop();
	}
});
