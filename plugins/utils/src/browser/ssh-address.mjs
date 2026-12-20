import { parse } from 'shell-quote';

function parsePort(value) {
	if (!/^\d+$/u.test(value)) return;
	const port = Number(value);
	if (port >= 1 && port <= 65535) return port;
}

function readCommand(tokens, explicitSsh) {
	let destination;
	let username;
	let port;
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token === '--') {
			destination ??= tokens[index + 1];
			break;
		}
		if (!token.startsWith('-')) {
			if (destination) {
				if (!explicitSsh) return;
				break; // The remaining arguments form the remote command.
			}
			destination = token;
			continue;
		}

		const option = token[1];
		// Consume values of SSH options such as -i and -J without importing them.
		if (!option || !'pliFJoOWbBcDEeILmPQRSUw'.includes(option)) continue;
		const value = token.slice(2) || tokens[++index];
		if (!value || value.startsWith('-')) return;
		const config = option === 'o' ? /^(port|user)(?:\s*=\s*|\s+)(.*)$/iu.exec(value.trim()) : undefined;
		const key = config?.[1].toLowerCase();
		if (option === 'p' || key === 'port') {
			port = parsePort(config?.[2] ?? value);
			if (port === undefined) return;
		} else if (option === 'l' || key === 'user') {
			username = (config?.[2] ?? value).trim();
			if (!username) return;
		}
	}
	if (destination) return { destination, username, port };
}

/** Extract connection fields from pasted text without evaluating shell syntax. */
export function parseQuickAddress(raw, { allowBareHost = false } = {}) {
	let tokens;
	try {
		tokens = parse(raw.trim(), (key) => `$${key}`);
	} catch {
		return;
	}
	if (!tokens.length || tokens.some((token) => typeof token !== 'string')) return;
	const explicitSsh = tokens.length > 1 && tokens[0].toLowerCase() === 'ssh';
	const command = tokens.length > 1 ? readCommand(explicitSsh ? tokens.slice(1) : tokens, explicitSsh) : undefined;
	if (tokens.length > 1 && !command) return;
	let target = command?.destination ?? tokens[0];
	let { username, port } = command ?? {};
	let parsed = explicitSsh || username !== undefined || port !== undefined;
	if (/^ssh:\/\//iu.test(target)) {
		target = target.slice(6).replace(/\/.*$/u, '');
		parsed = true;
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

	// Never put URI passwords into public usernames or suggested profile names.
	if (username?.includes(':') || (!parsed && !allowBareHost)) return;
	if (!host || host.startsWith('-') || /[\s/\\?#@\[\]$`<>;|&()]/u.test(host) || /[$`]/u.test(username ?? '')) return;
	return { host, ...(port !== undefined ? { port } : {}), ...(username ? { username } : {}) };
}
