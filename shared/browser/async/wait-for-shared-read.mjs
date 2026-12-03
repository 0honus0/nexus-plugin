export function waitForSharedRead(reading, signal) {
	if (!signal) return reading;
	return new Promise((resolve, reject) => {
		// A view can stop waiting without cancelling the read for other views.
		const abort = () => reject(signal.reason);

		if (signal.aborted) abort();
		else signal.addEventListener('abort', abort, { once: true });
		void reading.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
	});
}
