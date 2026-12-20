import { privateKeyMaxBytes } from '../shared/private-key-limits.js';

export async function readPrivateKey(input: HTMLInputElement, signal: AbortSignal): Promise<string | undefined> {
	const file = input.files?.[0];
	if (!file || signal.aborted) return;

	// A second selection can finish first. Only the current read may reset this input.
	const current = () => !signal.aborted && input.isConnected && input.files?.[0] === file;

	try {
		if (file.size > privateKeyMaxBytes)
			throw Object.assign(new Error('CREDENTIALS_FILE_TOO_LARGE'), { code: 'CREDENTIALS_FILE_TOO_LARGE' });
		const text = await file.text();
		if (current()) return text;
	} catch (cause) {
		if (current()) throw cause;
	} finally {
		if (current()) input.value = '';
	}
}
