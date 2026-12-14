import type { CreationReceipt } from '../shared/credentials-http-types.js';

function nonce(): string {
	// Plain HTTP origins expose getRandomValues but not always randomUUID.
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	bytes[6] = (bytes[6]! & 0x0f) | 0x40;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	const hex = Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('');
	return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

/** One editor lifetime. Never retain a copy or digest of a credential here. */
export class CredentialCreation {
	#receipt?: CreationReceipt;
	#edited = false;

	get attempted() {
		return !!this.#receipt;
	}

	changed() {
		this.#edited = true;
	}

	submit(revision?: number) {
		const retry = !!this.#receipt;
		if (!this.#receipt) {
			if (revision === undefined) throw new Error('CREDENTIALS_CATALOG_UNAVAILABLE');
			this.#receipt = { requestId: nonce(), draftId: nonce(), observedRevision: revision };
		} else if (this.#edited) {
			this.#receipt = { ...this.#receipt, draftId: nonce() };
		}
		this.#edited = false;
		return { receipt: this.#receipt, retry };
	}
}
