import { effectScope, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import type { PluginContextApi } from 'nexus-terminal/browser';
import type { RemoteDirectory } from '../../src/shared/workspace-file-types';
import { useFiles } from '../../src/browser/use-files';

const { shared } = vi.hoisted(() => ({ shared: { revision: undefined as unknown, sessions: { value: [] } } }));
vi.mock('../../src/browser/files/workspace-files-state', () => ({ useWorkspaceFilesState: () => shared }));
vi.mock('../../src/browser/transfers/workspace-transfers', () => ({ useWorkspaceTransfers: () => undefined }));

function fixture(directory = '.') {
	const revision = ref(0);
	shared.revision = revision;
	const online = ref(false);
	const enabled = ref(true);
	const scope = effectScope();
	const json = vi.fn<(path: string, schema: unknown, options: RequestInit) => Promise<unknown>>();
	const report = vi.fn();
	const controller = new AbortController();
	const files = scope.run(() =>
		useFiles(
			{
				signal: controller.signal,
				app: { http: { json }, log: { report } },
			} as unknown as PluginContextApi,
			'test',
			controller.signal,
			ref(directory),
			() => enabled.value,
			() => online.value,
			async () => {
				const remote = await json('terminal-directory', undefined, {});
				return typeof remote === 'string' ? remote : (remote as { path: string }).path;
			},
		),
	)!;
	return { files, json, report, online, enabled, revision, scope };
}

it('uses the last directory when a replacement SFTP session starts', async () => {
	const f = fixture('/retained');
	try {
		f.json.mockResolvedValueOnce({ path: '/retained', entries: [] });
		f.online.value = true;
		await vi.waitFor(() => expect(f.files.loaded.value).toBe(true));
		expect(f.json).toHaveBeenCalledWith(
			'sessions/test/directory?path=%2Fretained',
			expect.anything(),
			expect.anything(),
		);
		expect(f.files.path.value).toBe('/retained');
	} finally {
		f.scope.stop();
	}
});

it('reuses a directory prefetch after leaving and returning to its row', async () => {
	const f = fixture();
	try {
		f.json.mockResolvedValueOnce({ path: '/home', entries: [] });
		f.online.value = true;
		await vi.waitFor(() => expect(f.files.loaded.value).toBe(true));
		vi.useFakeTimers();
		const result = Promise.withResolvers<RemoteDirectory>();
		f.json.mockReturnValueOnce(result.promise);
		f.files.prefetch('/home/child');
		await vi.advanceTimersByTimeAsync(20);
		const request = f.json.mock.calls[1];
		expect(request?.[0]).toBe('sessions/test/directory?path=%2Fhome%2Fchild');

		f.files.cancelScheduledPrefetch();
		f.files.prefetch('/home/child');
		const opened = f.files.load('/home/child');
		expect(request?.[2].signal?.aborted).toBe(false);
		result.resolve({ path: '/home/child', entries: [] });
		expect(await opened).toBe('/home/child');
		expect(f.json).toHaveBeenCalledTimes(2);
	} finally {
		f.scope.stop();
		vi.useRealTimers();
	}
});

it('replaces a pending prefetch only when the pointer stays on another directory', async () => {
	const f = fixture();
	try {
		f.json.mockResolvedValueOnce({ path: '/home', entries: [] });
		f.online.value = true;
		await vi.waitFor(() => expect(f.files.loaded.value).toBe(true));
		vi.useFakeTimers();
		const first = Promise.withResolvers<RemoteDirectory>();
		f.json.mockReturnValueOnce(first.promise);
		f.files.prefetch('/home/first');
		await vi.advanceTimersByTimeAsync(20);
		const request = f.json.mock.calls[1];

		f.files.cancelScheduledPrefetch();
		f.files.prefetch('/home/passed');
		await vi.advanceTimersByTimeAsync(19);
		f.files.cancelScheduledPrefetch();
		await vi.advanceTimersByTimeAsync(1);
		expect(f.json).toHaveBeenCalledTimes(2);
		expect(request?.[2].signal?.aborted).toBe(false);

		f.json.mockResolvedValueOnce({ path: '/home/next', entries: [] });
		f.files.prefetch('/home/next');
		await vi.advanceTimersByTimeAsync(20);
		expect(request?.[2].signal?.aborted).toBe(true);
		first.resolve({ path: '/home/first', entries: [] });
		const opened = f.files.load('/home/next');
		expect(f.files.showDirectoryLoading.value).toBe(false);
		expect(await opened).toBe('/home/next');
		expect(f.json).toHaveBeenCalledTimes(3);
	} finally {
		f.scope.stop();
		vi.useRealTimers();
	}
});

it('keeps the refresh indicator idle while following the terminal and preserves the current path until listing arrives', async () => {
	const f = fixture();
	try {
		f.json.mockResolvedValueOnce({ path: '/old', entries: [] });
		f.online.value = true;
		await vi.waitFor(() => expect(f.files.loaded.value).toBe(true));
		const listing = Promise.withResolvers<RemoteDirectory>();
		f.json.mockResolvedValueOnce('/new').mockReturnValueOnce(listing.promise);
		const pending = f.files.followTerminal();
		await vi.waitFor(() => expect(f.files.loading.value).toBe(true));
		expect(f.files.showDirectoryLoading.value).toBe(true);
		expect(f.files.showRefreshLoading.value).toBe(false);
		expect(f.files.path.value).toBe('/old');
		expect(f.files.directoryChanging.value).toBe(true);
		listing.resolve({ path: '/new', entries: [] });
		await pending;
		expect(f.files.path.value).toBe('/new');
		expect(f.files.loading.value).toBe(false);

		const refresh = Promise.withResolvers<RemoteDirectory>();
		f.json.mockReturnValueOnce(refresh.promise);
		const manual = f.files.load();
		expect(f.files.showDirectoryLoading.value).toBe(true);
		expect(f.files.showRefreshLoading.value).toBe(true);
		refresh.resolve({ path: '/new', entries: [] });
		await manual;
		expect(f.files.showRefreshLoading.value).toBe(false);

		const background = Promise.withResolvers<RemoteDirectory>();
		f.json.mockReturnValueOnce(background.promise);
		f.revision.value++;
		expect(f.files.loading.value).toBe(true);
		expect(f.files.showDirectoryLoading.value).toBe(false);
		expect(f.files.showRefreshLoading.value).toBe(false);
		expect(f.files.directoryChanging.value).toBe(false);
		background.resolve({ path: '/new', entries: [] });
		await vi.waitFor(() => expect(f.files.loading.value).toBe(false));
	} finally {
		f.scope.stop();
	}
});

it('does not let a delayed terminal directory lookup overwrite newer manual navigation', async () => {
	const f = fixture();
	try {
		f.json.mockResolvedValueOnce({ path: '/old', entries: [] });
		f.online.value = true;
		await vi.waitFor(() => expect(f.files.loaded.value).toBe(true));
		const cwd = Promise.withResolvers<{ path: string }>();
		f.json.mockReturnValueOnce(cwd.promise).mockResolvedValueOnce({ path: '/manual', entries: [] });
		const pending = f.files.followTerminal();
		await f.files.load('/manual');
		cwd.resolve({ path: '/late' });
		await pending;
		expect(f.files.path.value).toBe('/manual');
		expect(f.json).toHaveBeenCalledTimes(3);
		expect(f.report).not.toHaveBeenCalled();
	} finally {
		f.scope.stop();
	}
});

it('ignores a terminal directory result after disconnect', async () => {
	const f = fixture();
	try {
		f.json.mockResolvedValueOnce({ path: '/old', entries: [] });
		f.online.value = true;
		await vi.waitFor(() => expect(f.files.loaded.value).toBe(true));
		const cwd = Promise.withResolvers<{ path: string }>();
		f.json.mockReturnValueOnce(cwd.promise);
		const pending = f.files.followTerminal();
		f.online.value = false;
		cwd.resolve({ path: '/late' });
		await pending;
		expect(f.files.path.value).toBe('/old');
		expect(f.json).toHaveBeenCalledTimes(2);
		expect(f.files.loading.value).toBe(false);
	} finally {
		f.scope.stop();
	}
});

it('retries the failed directory from its notice and expires the notice after navigation', async () => {
	const f = fixture();
	try {
		f.json.mockResolvedValueOnce({ path: '/home', entries: [] });
		f.online.value = true;
		await vi.waitFor(() => expect(f.files.loaded.value).toBe(true));
		f.json.mockRejectedValueOnce(new Error('directory read failed'));
		await f.files.load('/target');
		expect(f.files.path.value).toBe('/home');
		const { retry } = f.report.mock.calls[0][0];
		expect(retry.signal.aborted).toBe(false);
		f.json.mockResolvedValueOnce({ path: '/target', entries: [] });
		await retry.run();
		expect(f.files.path.value).toBe('/target');
		expect(f.json.mock.calls[2][0]).toBe('sessions/test/directory?path=%2Ftarget');

		f.json.mockRejectedValueOnce(new Error('directory read failed'));
		await f.files.load('/old');
		const previous = f.report.mock.calls[1][0].retry;
		f.json.mockResolvedValueOnce({ path: '/new', entries: [] });
		await f.files.load('/new');
		expect(previous.signal.aborted).toBe(true);
		await previous.run();
		expect(f.json).toHaveBeenCalledTimes(5);
		expect(f.files.path.value).toBe('/new');
	} finally {
		f.scope.stop();
	}
});
