function parsePort(value) {
	if (!/^\d+$/u.test(value)) return;
	const port = Number(value);
	if (port >= 1 && port <= 65535) return port;
}

/** Parse an SSH command or address with a protocol, username, or port to extract. */
export function parseQuickAddress(raw) {
	let target = raw.trim();
	if (!target) return;

	let username;
	let port;
	let parsed = false;

	if (/^ssh\s+/iu.test(target)) {
		parsed = true;
		const tokens = target.split(/\s+/u).slice(1);
		let destination;
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i];
			if (token.startsWith('-p')) {
				port = parsePort(token === '-p' ? (tokens[++i] ?? '') : token.slice(2));
				if (port === undefined) return;
			} else if (token === '-l' && tokens[i + 1]) {
				username = tokens[++i];
			} else if (token.startsWith('-')) {
				// Skip the value of SSH options such as -i key.pem.
				if (/^-[iFJoOWbcDEeILmQRSUw]$/u.test(token) && tokens[i + 1]) i++;
			} else {
				destination ??= token;
			}
		}
		if (!destination) return;
		target = destination;
	} else if (/^ssh:\/\//iu.test(target)) {
		parsed = true;
		target = target.slice(6).replace(/\/.*$/u, '');
	}

	const at = target.lastIndexOf('@');
	if (at > 0) {
		username = target.slice(0, at).trim();
		target = target.slice(at + 1).trim();
		if (!username || !target) return;
		parsed = true;
	}

	let host = target;
	if (target.startsWith('[')) {
		const bracketed = /^\[([^\]]+)\](?::(\d+))?$/u.exec(target);
		if (!bracketed) return;
		host = bracketed[1].trim();
		if (bracketed[2] !== undefined) {
			port = parsePort(bracketed[2]);
			if (port === undefined) return;
		}
		parsed = true;
	} else {
		const colon = target.lastIndexOf(':');
		// An unbracketed IPv6 address contains more than one colon.
		if (colon > 0 && target.indexOf(':') === colon) {
			port = parsePort(target.slice(colon + 1));
			if (port === undefined) return;
			host = target.slice(0, colon).trim();
			parsed = true;
		}
	}

	if (!parsed || !host || /[\s/\\?#@]/u.test(host)) return;
	return { host, ...(port !== undefined ? { port } : {}), ...(username ? { username } : {}) };
}
