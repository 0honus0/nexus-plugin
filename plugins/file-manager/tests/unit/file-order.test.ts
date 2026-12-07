import { effectScope, nextTick, ref, shallowRef } from 'vue';
import { expect, it, vi } from 'vitest';
import type { FileEntry } from '../../src/shared/workspace-file-types';
import { fileSortKeys, orderedFileIndices, type FileSort, type FileSortKeys } from '../../src/browser/files/file-order';
import { useFileOrder } from '../../src/browser/files/use-file-order';

const { workers } = vi.hoisted(() => ({
	workers: [] as {
		terminate: ReturnType<typeof vi.fn>;
		onmessage?: (e: { data: Uint32Array }) => void;
		onerror?: (e: { preventDefault(): void }) => void;
		keys?: FileSortKeys;
	}[],
}));
vi.mock('../../src/browser/files/file-order.worker?worker', () => ({
	default: class {
		terminate = vi.fn();
		keys?: FileSortKeys;

		constructor() {
			workers.push(this);
		}

		postMessage(keys: FileSortKeys) {
			this.keys = keys;
		}
	},
}));

function entry(name: string, kind: FileEntry['kind'] = 'file', size = 0, modifiedAt = 0): FileEntry {
	return { name, path: '/' + name, kind, size, modifiedAt, mode: 0 };
}

it('keeps directories first, natural name ties stable, and compares full file sizes and times', () => {
	const rows = [
		entry('10.log', 'file', 2 ** 34, 10),
		entry('2.log', 'file', 5, 2 ** 40),
		entry('dir', 'directory'),
		entry('2.log', 'link', 5),
	];
	expect([...orderedFileIndices(fileSortKeys(rows, { field: 'name', direction: 'asc' }))]).toEqual([2, 1, 3, 0]);
	expect([...orderedFileIndices(fileSortKeys(rows, { field: 'name', direction: 'desc' }))]).toEqual([2, 0, 1, 3]);
	expect([...orderedFileIndices(fileSortKeys(rows, { field: 'size', direction: 'desc' }))]).toEqual([2, 0, 1, 3]);
	expect([...orderedFileIndices(fileSortKeys(rows, { field: 'size', direction: 'asc' }))]).toEqual([2, 1, 3, 0]);
	expect([...orderedFileIndices(fileSortKeys(rows, { field: 'modified', direction: 'desc' }))]).toEqual([2, 1, 0, 3]);
});

it('groups file suffixes without regard to case and keeps directories first in either direction', () => {
	const rows = [
		entry('photo.PNG'),
		entry('10.TXT'),
		entry('2.txt'),
		entry('docs.pdf', 'directory'),
		entry('.env'),
		entry('archive.tar.gz'),
		entry('single.gz'),
	];
	const keys = fileSortKeys(rows, { field: 'type', direction: 'asc' });
	expect(keys.suffixes).toEqual(['.png', '.txt', '.txt', '', '', '.tar.gz', '.gz']);
	expect([...orderedFileIndices(keys)]).toEqual([3, 4, 6, 0, 5, 2, 1]);
	expect([...orderedFileIndices({ ...keys, direction: 'desc' })]).toEqual([3, 2, 1, 5, 0, 6, 4]);
});

it('rejects late sorts after navigation and recovers when the current worker cannot load', async () => {
	const scope = effectScope();
	const rows = shallowRef(Array.from({ length: 5000 }, (_, i) => entry(i + '.txt')));
	const sort = ref<FileSort>({ field: 'name', direction: 'asc' });
	const directory = ref('/old');
	const view = scope.run(() => useFileOrder(rows, sort, directory))!;
	try {
		const first = workers.at(-1)!;
		expect(view.sorting.value).toBe(true);
		expect(view.showSortLoading.value).toBe(true);
		directory.value = '/new';
		rows.value = [entry('new')];
		await nextTick();
		first.onmessage!({ data: new Uint32Array([0]) });
		expect(first.terminate).toHaveBeenCalled();
		expect(view.ordered.value[0]).toBe(rows.value[0]);

		rows.value = Array.from({ length: 5000 }, (_, i) => entry(i + '.bin', 'file', i));
		sort.value = { field: 'size', direction: 'desc' };
		await nextTick();
		const second = workers.at(-1)!;
		expect(second.keys?.values?.at(-1)).toBe(4999);
		expect(view.showSortLoading.value).toBe(true);
		expect(view.ordered.value.map((row) => row.name)).toEqual(['new']);
		second.onerror!({ preventDefault() {} });
		expect(view.sorting.value).toBe(false);
		expect(view.ordered.value[0]).toBe(rows.value.at(-1));

		sort.value = { field: 'name', direction: 'asc' };
		await nextTick();
		expect(view.ordered.value[0]).toBe(rows.value.at(-1));
		const third = workers.at(-1)!;
		third.onmessage!({ data: orderedFileIndices(third.keys!) });
		expect(view.ordered.value[0]).toBe(rows.value[0]);
		expect(third.terminate).toHaveBeenCalledOnce();

		const previousOrder = view.ordered.value;
		rows.value = [...rows.value].reverse();
		await nextTick();
		expect(view.sorting.value).toBe(true);
		expect(view.showSortLoading.value).toBe(false);
		expect(view.ordered.value).toBe(previousOrder);
	} finally {
		scope.stop();
	}
});
