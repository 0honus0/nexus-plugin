import { expect, it, vi } from 'vitest';
import { DirectoryCache, directoryCacheLimit } from '../../src/browser/files/directory-cache';
import type { RemoteDirectory } from '../../src/shared/workspace-file-types';

it('shares an in-flight directory request and caches the canonical path', async () => {
	const response = Promise.withResolvers<RemoteDirectory>();
	const request = vi.fn(() => response.promise);
	const cache = new DirectoryCache(request, new AbortController().signal);
	const read = cache.read('.');
	expect(cache.read('.')).toBe(read);

	const listing = { path: '/home', entries: [] };
	response.resolve(listing);
	expect(await read).toBe(listing);
	expect(await cache.read('/home')).toBe(listing);
	expect(request).toHaveBeenCalledOnce();
});

it('discards a superseded listing even when the server answers after cancellation', async () => {
	const stale = Promise.withResolvers<RemoteDirectory>();
	const fresh = { path: '/folder', entries: [] };
	const received = Promise.withResolvers<AbortSignal>();
	const request = vi.fn(async (_path: string, signal: AbortSignal) => {
		if (request.mock.calls.length > 1) return fresh;
		received.resolve(signal);
		return stale.promise;
	});
	const cache = new DirectoryCache(request, new AbortController().signal);
	const first = cache.read('/folder');
	const oldSignal = await received.promise;
	cache.invalidate();
	expect(oldSignal.aborted).toBe(true);
	expect(await cache.read('/folder')).toBe(fresh);
	stale.resolve({ path: '/folder', entries: [] });
	await expect(first).rejects.toMatchObject({ name: 'AbortError' });
	expect(cache.get('/folder')).toBe(fresh);
});

it('aborts a superseded large directory read even when navigating back to a cached path', async () => {
	const listing = { path: '/small', entries: [] };
	const slow = Promise.withResolvers<RemoteDirectory>();
	const started = Promise.withResolvers<AbortSignal>();
	const cache = new DirectoryCache(async (path, signal) => {
		if (path === '/small') return listing;
		started.resolve(signal);
		return slow.promise;
	}, new AbortController().signal);
	await cache.read('/small');
	const abandoned = cache.read('/large');
	const signal = await started.promise;
	expect(cache.read('/large')).toBe(abandoned);
	expect(await cache.read('/small')).toBe(listing);
	expect(signal.aborted).toBe(true);
	slow.resolve({ path: '/large', entries: [] });
	await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' });
	expect(cache.get('/large')).toBeUndefined();
});

it('does not serve a cached listing after its SSH session has been released', async () => {
	const session = new AbortController();
	const request = vi.fn(async (path: string) => ({ path, entries: [] }));
	const cache = new DirectoryCache(request, session.signal);
	const path = '/home/fixture';
	await cache.read(path);
	expect(cache.get(path)?.path).toBe(path);
	const reason = new Error('session ended');
	session.abort(reason);
	expect(cache.get(path)).toBeUndefined();
	await expect(cache.read(path)).rejects.toBe(reason);
	expect(request).toHaveBeenCalledOnce();
});

it('evicts the oldest untouched directory and rereads expired listings', async () => {
	let now = 0;
	const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
	try {
		const request = vi.fn(async (path: string) => ({ path, entries: [] }));
		const cache = new DirectoryCache(request, new AbortController().signal);
		for (let index = 0; index < directoryCacheLimit; index++) await cache.read(`/folder-${index}`);
		const touched = cache.get('/folder-0');
		await cache.read('/another');
		expect(cache.get('/folder-1')).toBeUndefined();
		expect(cache.get('/folder-0')).toBe(touched);
		now = 5 * 60_000;
		expect(await cache.read('/folder-0')).not.toBe(touched);
		expect(request).toHaveBeenCalledTimes(directoryCacheLimit + 2);
	} finally {
		clock.mockRestore();
	}
});
