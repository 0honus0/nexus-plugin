import { computed, onScopeDispose, ref, type Ref } from 'vue';
import type { Credential, CredentialPickerProps } from './credentials-client-contract.js';

export function useCredentialPicker(
	props: CredentialPickerProps,
	items: Readonly<Ref<readonly Credential[]>>,
	lifetime: AbortSignal,
	onFinish: (item: Credential | undefined) => void,
) {
	const scope = new AbortController();
	const signal = AbortSignal.any([scope.signal, props.signal, props.view.signal, lifetime]);
	const open = ref(true);
	const query = ref('');
	const candidates = computed(() => {
		const text = query.value.trim().toLowerCase();
		return items.value.filter(
			(item) =>
				props.types.includes(item.type) &&
				(!text || item.name.toLowerCase().includes(text) || item.username.toLowerCase().includes(text)),
		);
	});

	function finish(item?: Credential) {
		if (!open.value || (item && (signal.aborted || !props.types.includes(item.type)))) return;
		open.value = false;
		scope.abort();
		onFinish(item);
	}

	onScopeDispose(() => {
		open.value = false;
		scope.abort();
	});
	if (signal.aborted) finish();
	else signal.addEventListener('abort', () => finish(), { once: true });
	return { open, candidates, query, signal, finish };
}
