import { onScopeDispose, ref, watch } from 'vue';

const maxBytes = 64 * 1024;

// Only OSC 52's clipboard destination and its default are supported. A query,
// a clear request or non-text data must never reach the browser clipboard.
function decodeClipboard(data: string) {
	if (data.length > 2 + 4 * Math.ceil(maxBytes / 3) || !/^c?;[A-Za-z0-9+/]+=*$/u.test(data)) return;
	try {
		const bytes = atob(data.slice(data.indexOf(';') + 1));
		if (bytes.length > maxBytes) return;
		const text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0)));
		if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text)) return text;
	} catch {
		// Invalid base64 or UTF-8.
	}
}

export function useRemoteClipboard(enabled: () => boolean, report: (code: string) => void) {
	const pending = ref('');
	const reviewing = ref(false);
	const writing = ref(false);
	let revision = 0;

	function dismiss() {
		revision++;
		reviewing.value = false;
		pending.value = '';
	}

	function offer(data: string) {
		// A later request cannot change what the user is about to approve.
		if (enabled() && !pending.value && !writing.value) pending.value = decodeClipboard(data) ?? '';
		// Consume every OSC 52 sequence, including reads. Never send a reply.
		return true;
	}

	async function confirm() {
		if (!enabled() || !reviewing.value || !pending.value || writing.value) return;
		const current = revision;
		writing.value = true;
		try {
			await navigator.clipboard.writeText(pending.value);
			if (current === revision) dismiss();
		} catch {
			if (current === revision) report('WORKSPACE_CLIPBOARD_WRITE_FAILED');
		} finally {
			writing.value = false;
		}
	}

	watch(
		enabled,
		(allowed) => {
			if (!allowed) dismiss();
		},
		{ flush: 'sync' },
	);
	onScopeDispose(dismiss);
	return { pending, reviewing, writing, offer, dismiss, confirm };
}
