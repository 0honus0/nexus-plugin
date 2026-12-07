export async function readWithRetry(log, signal, code, read) {
	if (signal.aborted) return;
	try {
		await read();
	} catch {
		if (!signal.aborted) log.report({ level: 'error', code, userVisible: true, retry: { signal, run: read } });
	}
}
