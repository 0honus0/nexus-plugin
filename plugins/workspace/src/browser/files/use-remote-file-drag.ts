import { onScopeDispose, ref } from 'vue';
import { useEventListener } from '@vueuse/core';
import type { FileEntry } from '../../shared/workspace-file-types';

const dragType = 'application/x-nexus-workspace-file';

export function useRemoteFileDrag(
	enabled: () => boolean,
	viewport: () => HTMLElement | null | undefined,
	readEntry: (path: string) => FileEntry | undefined,
	selected: (entry: FileEntry) => readonly FileEntry[],
	move: (paths: readonly string[], directory: string) => void,
) {
	const dropPath = ref<string>();
	let paths: string[] = [];
	let position = 0;
	let frame = 0;

	function stopScroll() {
		cancelAnimationFrame(frame);
		frame = 0;
	}

	function clear() {
		paths = [];
		dropPath.value = undefined;
		stopScroll();
	}

	function target(event: DragEvent) {
		const row = (event.target as Element | null)?.closest<HTMLElement>('[data-file-path]');
		const path = row?.dataset.filePath;
		if (row && path && viewport()?.contains(row)) return readEntry(path);
	}

	function destination(event: DragEvent) {
		if (!enabled()) return;
		const entry = target(event);
		if (
			entry?.kind === 'directory' &&
			paths.every((path) => {
				const parent = path.slice(0, path.lastIndexOf('/')) || '/';
				return entry.path !== parent && entry.path !== path && !entry.path.startsWith(path + '/');
			})
		)
			return entry.path;
	}

	function start(event: DragEvent) {
		clear();
		const entry = target(event);
		if (!enabled() || !entry || entry.name === '..' || !event.dataTransfer) return;
		paths = selected(entry).map((item) => item.path);
		event.dataTransfer.setData(dragType, 'move');
		event.dataTransfer.effectAllowed = 'move';
	}

	function scroll() {
		frame = 0;
		const list = viewport();
		if (!list || !dropPath.value || !enabled()) return;
		const { top, bottom, height } = list.getBoundingClientRect();
		const edge = Math.min(40, height / 4);
		const distance = Math.min(position - top, bottom - position);
		if (distance < 0 || distance >= edge) return;
		const direction = position < (top + bottom) / 2 ? -1 : 1;
		const previous = list.scrollTop;
		list.scrollTop += direction * Math.min(16, (edge - distance) / 2);
		if (list.scrollTop !== previous) frame = requestAnimationFrame(scroll);
	}

	function over(event: DragEvent) {
		if (!paths.length || !event.dataTransfer?.types.includes(dragType)) return;
		// Local upload and remote move share a surface. Let only the owning drag handle it.
		event.stopImmediatePropagation();
		const path = destination(event);
		dropPath.value = path;
		if (!path) {
			event.dataTransfer.dropEffect = 'none';
			stopScroll();
			return;
		}
		event.preventDefault();
		event.dataTransfer.dropEffect = 'move';
		position = event.clientY;
		if (!frame) frame = requestAnimationFrame(scroll);
	}

	function leave(event: DragEvent) {
		if (!paths.length) return;
		event.stopImmediatePropagation();
		const next = event.relatedTarget;
		if (next instanceof Node && viewport()?.contains(next)) return;
		dropPath.value = undefined;
		stopScroll();
	}

	function drop(event: DragEvent) {
		if (!paths.length || !event.dataTransfer?.types.includes(dragType)) return;
		event.stopImmediatePropagation();
		const path = destination(event);
		const sources = paths;
		clear();
		if (!path) return;
		event.preventDefault();
		move(sources, path);
	}

	useEventListener('dragend', clear);
	onScopeDispose(clear);
	return { dropPath, clear, start, over, leave, drop };
}
