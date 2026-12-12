import type { Credential, CredentialsClientApi } from '@nexus-terminal/credentials/credentials-client-api';
import { computed, ref, type Ref } from 'vue';

type CredentialMode = 'select' | 'create';

export function singleAddedCredential(before?: readonly Credential[], after?: readonly Credential[]) {
	if (!before || !after) return;
	const known = new Set(before.map(({ id }) => id));
	const added = after.filter(({ id }) => !known.has(id));
	if (added.length === 1) return added[0];
}

export function useCredentialSelection(
	credentials: Readonly<Ref<CredentialsClientApi | undefined>>,
	canInlineCreate: Readonly<Ref<boolean>>,
	savedId?: string | null,
) {
	const catalog = computed(() => (credentials.value?.loaded.value ? credentials.value.items.value : undefined));
	const addressUsername = ref<string>();
	const managerAddition = ref<Credential>();
	// An explicit "none" must survive subsequent pastes and catalog refreshes.
	const chosenId = ref(savedId ?? undefined);
	const chosenMode = ref<CredentialMode>();
	const matches = computed(() => {
		const user = addressUsername.value ?? managerAddition.value?.username;
		return user ? catalog.value?.filter(({ username }) => username === user) : undefined;
	});
	const credentialId = computed({
		get: () => {
			if (chosenId.value) return chosenId.value;
			if (matches.value?.length !== 1) return 'none';
			const match = matches.value[0]!;
			return addressUsername.value || match.id === managerAddition.value?.id ? match.id : 'none';
		},

		set: (value: string) => {
			chosenId.value = value;
			chosenMode.value = 'select';
		},
	});
	const credentialMode = computed<CredentialMode>(() => {
		if (!canInlineCreate.value) return 'select';
		if (chosenMode.value) return chosenMode.value;
		return !chosenId.value && (matches.value ?? catalog.value)?.length === 0 ? 'create' : 'select';
	});

	return { catalog, addressUsername, managerAddition, credentialId, credentialMode, chosenMode };
}
