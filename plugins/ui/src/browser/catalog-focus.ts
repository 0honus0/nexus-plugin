import { nextTick, onScopeDispose, useTemplateRef } from 'vue';

// The catalogs remove and recreate their list controls as reads and edits settle.
export function useCatalogFocus(view: AbortSignal) {
	const lifetime = new AbortController();
	onScopeDispose(() => lifetime.abort());
	const signal = AbortSignal.any([view, lifetime.signal]);
	const catalogRoot = useTemplateRef<HTMLElement>('catalogRoot');
	let opener: HTMLElement | undefined;

	function fallback(root: HTMLElement, order: readonly string[]) {
		const doc = root.ownerDocument;
		if (signal.aborted || root !== catalogRoot.value || !root.isConnected || doc.activeElement !== doc.body) return;
		for (const key of order) {
			const target = root.querySelector<HTMLElement>(`[data-catalog-focus="${key}"]:not(:disabled)`);
			if (!target || target.closest('[inert], [hidden]') || !target.getClientRects().length) continue;
			target.focus();
			if (doc.activeElement === target) return;
		}
	}

	async function afterRead(trigger: HTMLElement | undefined, read: () => Promise<unknown>, order: readonly string[]) {
		const root = catalogRoot.value;
		if (!trigger || !root || signal.aborted) {
			await read();
			return;
		}

		const doc = root.ownerDocument;
		const interaction = new AbortController();
		const until = AbortSignal.any([signal, interaction.signal]);

		const abandon = () => interaction.abort();

		const options = { capture: true, signal: until };
		doc.addEventListener('pointerdown', abandon, options);
		doc.addEventListener('keydown', abandon, options);
		doc.addEventListener(
			'focusin',
			(event) => {
				if (event.target !== trigger) abandon();
			},
			options,
		);
		doc.defaultView?.addEventListener('blur', abandon, { signal: until });

		try {
			await read();
			await nextTick();
			if (!until.aborted && !trigger.isConnected) fallback(root, order);
		} finally {
			interaction.abort();
		}
	}

	function retry(event: MouseEvent, read: () => Promise<unknown>) {
		const trigger = event.currentTarget;
		const keyboard =
			event.detail === 0 && trigger instanceof HTMLElement && trigger.ownerDocument.activeElement === trigger;
		return afterRead(keyboard ? trigger : undefined, read, ['retry', 'search', 'add']);
	}

	function rememberOpener() {
		const root = catalogRoot.value;
		const target = root?.ownerDocument.activeElement;
		opener =
			target instanceof HTMLElement && root?.contains(target) && target.matches(':focus-visible')
				? target
				: undefined;
	}

	function onDialogCloseFocus() {
		const root = catalogRoot.value;
		const previous = opener;
		opener = undefined;
		if (!root || !previous) return;
		void nextTick(() => {
			if (!previous.isConnected && !opener) fallback(root, ['search', 'add']);
		});
	}

	function afterDelete(read: () => Promise<unknown>) {
		return afterRead(opener, read, ['search', 'add']);
	}

	return { retry, rememberOpener, onDialogCloseFocus, afterDelete };
}
