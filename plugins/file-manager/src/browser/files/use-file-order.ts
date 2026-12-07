import { computed, ref, shallowRef, watch, type Ref } from 'vue';
import type { FileEntry } from '../../shared/workspace-file-types';
import DirectorySortWorker from './file-order.worker?worker';
import { fileSortKeys, orderedFileIndices, type FileSort } from './file-order';

// Small directories sort in one frame without starting a worker.
const workerThreshold = 4096;

export function useFileOrder(
	source: Readonly<Ref<FileEntry[]>>,
	sort: Readonly<Ref<FileSort>>,
	directory: Readonly<Ref<string | undefined>>,
) {
	const ordered = shallowRef<FileEntry[]>([]);
	const sorting = ref(false);
	let appliedSort: FileSort | undefined;
	const showSortLoading = computed(() => sorting.value && (!ordered.value.length || appliedSort !== sort.value));

	watch(
		[source, sort, directory],
		([entries, criterion, path], [, , previousPath], onCleanup) => {
			let worker: Worker | undefined;
			let active = true;
			onCleanup(() => {
				active = false;
				worker?.terminate();
			});

			function apply(order: Uint32Array) {
				if (!active) return;
				appliedSort = criterion;
				ordered.value = Array.from(order, (index) => entries[index]);
				sorting.value = false;
				worker?.terminate();
				worker = undefined;
			}

			if (entries.length < workerThreshold) {
				apply(orderedFileIndices(fileSortKeys(entries, criterion)));
				return;
			}

			sorting.value = true;
			// Keep the last complete view during a refresh, including its scroll position.
			if (path !== previousPath) ordered.value = [];
			// Transfer only sort keys. Paths, metadata and the original row objects stay in the view.
			const keys = fileSortKeys(entries, criterion);

			function sortLocally() {
				if (active) apply(orderedFileIndices(fileSortKeys(entries, criterion)));
			}

			try {
				worker = new DirectorySortWorker();
				worker.onmessage = ({ data }: MessageEvent<Uint32Array>) => apply(data);
				worker.onerror = (event) => {
					event.preventDefault();
					sortLocally();
				};
				worker.onmessageerror = sortLocally;
				worker.postMessage(
					keys,
					keys.values ? [keys.directories.buffer, keys.values.buffer] : [keys.directories.buffer],
				);
			} catch {
				sortLocally();
			}
		},
		{ immediate: true },
	);

	return { ordered, sorting, showSortLoading };
}
