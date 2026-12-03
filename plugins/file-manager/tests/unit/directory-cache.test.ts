import { expect, it, vi } from 'vitest';
import { DirectoryCache } from '../../src/browser/files/directory-cache';
import type { RemoteDirectory } from '../../src/shared/workspace-file-types';

it('shares an in-flight directory request and caches the canonical path', async () => {
	const response = Promise.withResolvers<RemoteDirectory>();
	const request = vi.fn(() => response.promise);
	const cache = new DirectoryCache(request, new AbortController().signal);
	const read = cache.read('.');
	expect(cache.idle()).toBe(false);
	expect(cache.read('.')).toBe(read);

	const listing = { path: '/home', entries: [] };
	response.resolve(listing);
	expect(await read).toBe(listing);
	expect(await cache.read('/home')).toBe(listing);
	expect(cache.idle()).toBe(true);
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
