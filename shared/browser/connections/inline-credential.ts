import type { CredentialInput } from '@nexus-terminal/credentials/credentials-client-api';

export function inlineCredentialInput(
	type: CredentialInput['type'],
	draft: { name: string; username: string; password: string; privateKey: string; passphrase: string },
	defaultName: string,
): CredentialInput | undefined {
	const username = draft.username.trim();
	const name = draft.name.trim() || defaultName.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '');
	if (!username || !name) return;
	if (type === 'password') {
		if (draft.password) return { name, username, type, password: draft.password };
		return;
	}
	if (!draft.privateKey) return;
	return {
		name,
		username,
		type,
		privateKey: draft.privateKey,
		...(draft.passphrase ? { passphrase: draft.passphrase } : {}),
	};
}
