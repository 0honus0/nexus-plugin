/** The plugin build places its entry stylesheet next to the JavaScript entry. */
export function attachPluginStylesheet(scope, entryURL) {
	scope.signal.throwIfAborted();
	const stylesheet = document.createElement('link');
	stylesheet.rel = 'stylesheet';
	stylesheet.href = new URL('index.css', entryURL).href;
	scope.onDispose(() => stylesheet.remove());
	document.head.append(stylesheet);
}
