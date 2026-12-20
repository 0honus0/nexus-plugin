import { computed, onScopeDispose, shallowRef, watch, type Ref } from 'vue';
import { readPrivateKey } from './private-key.js';

/** Replacing the input or editing its text supersedes a pending file selection. */
export function usePrivateKeyUpload(
	file: Readonly<Ref<HTMLInputElement | undefined>>,
	signal: AbortSignal,
	draft: Readonly<Ref<{ privateKey: string }>>,
	report: (cause: unknown) => void,
) {
	const pending = shallowRef<AbortController>();
	const readingKey = computed(() => !!pending.value);

	function cancel() {
		pending.value?.abort();
		pending.value = undefined;
	}

	watch(file, cancel, { flush: 'sync' });
	watch(
		() => draft.value.privateKey,
		() => {
			if (pending.value && file.value) file.value.value = '';
			cancel();
		},
		{ flush: 'sync' },
	);
	onScopeDispose(cancel);

	async function upload() {
		const input = file.value;
		if (!input || signal.aborted) return;
		cancel();
		const operation = new AbortController();
		pending.value = operation;
		const active = AbortSignal.any([operation.signal, signal]);
		try {
			const content = await readPrivateKey(input, active);
			if (content !== undefined && !active.aborted) draft.value.privateKey = content;
		} catch (cause) {
			if (!active.aborted) report(cause);
		} finally {
			if (pending.value === operation) pending.value = undefined;
		}
	}

	return { readingKey, upload };
}
