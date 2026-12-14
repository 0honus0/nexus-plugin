import type { Credential, CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
import { computed, ref, type Ref } from 'vue';
import type { ConnectionType } from '../shared/connection-types.js';

type CredentialMode = 'select' | 'create';

export function acceptsCredential(protocol: ConnectionType | 'proxy', type: Credential['type']): boolean {
	return type === 'password' || (protocol === 'ssh' && type === 'privateKey');
}

export function useCredentialSelection(
	credentials: Readonly<Ref<CredentialsClientApi | undefined>>,
	protocol: Readonly<Ref<ConnectionType>>,
	savedId?: string | null,
) {
	const catalog = computed(() =>
		credentials.value?.loaded.value
			? credentials.value.items.value.filter(({ type }) => acceptsCredential(protocol.value, type))
			: undefined,
	);
	const canInlineCreate = computed(() => !!credentials.value && protocol.value !== 'vnc');
	const addressUsername = ref<string>();
	// An explicit "none" must survive subsequent pastes and catalog refreshes.
	const chosenId = ref(savedId === null ? 'none' : savedId);
	const chosenMode = ref<CredentialMode>();
	const matches = computed(() => {
		const user = addressUsername.value;
		return user ? catalog.value?.filter(({ username }) => username === user) : undefined;
	});
	const credentialId = computed({
		get: () => {
			if (chosenId.value) {
				if (chosenId.value === 'none') return 'none';
				const item = credentials.value?.items.value.find(({ id }) => id === chosenId.value);
				return item && !acceptsCredential(protocol.value, item.type) ? undefined : chosenId.value;
			}
			if (matches.value?.length !== 1) return;
			return matches.value[0]!.id;
		},

		set: (value: string | undefined) => {
			chosenId.value = value ?? 'none';
			chosenMode.value = 'select';
		},
	});
	const credentialMode = computed<CredentialMode>(() => {
		if (!canInlineCreate.value) return 'select';
		if (chosenMode.value) return chosenMode.value;
		return !chosenId.value && (matches.value ?? catalog.value)?.length === 0 ? 'create' : 'select';
	});

	// The select hides incompatible entries; that is not an explicit choice
	// to unlink. A pasted username is also unresolved until the initial list.
	const selectionIssue = computed(() => {
		if (credentialMode.value !== 'select') return;
		if (chosenId.value && chosenId.value !== 'none' && credentialId.value === undefined)
			return 'CREDENTIALS_KEY_TYPE_UNSUPPORTED';
		if (!chosenId.value && addressUsername.value && !catalog.value) return 'CREDENTIALS_CATALOG_UNAVAILABLE';
	});

	const ambiguous = computed(
		() => credentialMode.value === 'select' && !chosenId.value && (matches.value?.length ?? 0) > 1,
	);

	return {
		catalog,
		canInlineCreate,
		addressUsername,
		selectionIssue,
		ambiguous,
		credentialId,
		credentialMode,
		chosenMode,
	};
}
