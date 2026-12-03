/** The plugin build places its entry stylesheet next to the JavaScript entry. */
export function attachPluginStylesheet(scope, entryURL) {
	scope.signal.throwIfAborted();
	const stylesheet = document.createElement('link');
	stylesheet.rel = 'stylesheet';
	stylesheet.href = new URL('index.css', entryURL).href;
	document.head.append(stylesheet);
	scope.onDispose(() => stylesheet.remove());
}
