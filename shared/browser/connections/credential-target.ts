import type { Connection } from '@nexus-terminal/connections/connections-client-api';
import type { Credential } from '@nexus-terminal/credentials/credentials-client-api';

/** 返回本次连接需要补全认证的档案。目录尚未加载时不推断已绑定的凭据失效。 */
export function credentialTarget(
	connection: Connection,
	catalog: readonly Connection[],
	credentials?: readonly Credential[],
): string | undefined {
	const valid = (id: string, passwordOnly: boolean) =>
		!credentials || credentials.some((item) => item.id === id && (!passwordOnly || item.type === 'password'));

	const { id, type, route, credentialId } = connection;
	if (credentialId ? !valid(credentialId, type !== 'ssh') : type !== 'vnc') return id;
	if (type !== 'ssh') return;
	if (route?.kind === 'proxy' && route.credentialId && !valid(route.credentialId, true)) return id;
	if (route?.kind !== 'jump') return;
	for (const jumpId of route.connectionIds) {
		const jump = catalog.find((item) => item.id === jumpId);
		if (!jump || jump.type !== 'ssh' || (jump.route && jump.route.kind !== 'direct')) return id;
		if (!jump.credentialId || !valid(jump.credentialId, false)) return jumpId;
	}
}
