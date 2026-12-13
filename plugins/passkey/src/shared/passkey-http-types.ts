import type {
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { z } from 'zod';

export const EmptySchema = z.strictObject({});

const Base64Schema = z
	.string()
	.min(1)
	.max(32768)
	.regex(/^[a-zA-Z0-9_-]+$/u);

const ChallengeSchema = z.object({ challenge: Base64Schema });

export const PasskeyOriginSchema = z
	.string()
	.max(512)
	.refine((value) => {
		const url = URL.parse(value);
		if (!url || url.origin !== value) return false;
		if (url.protocol === 'http:') return url.hostname === 'localhost';
		// WebAuthn's relying party ID requires a domain. URL normalizes IPv4 and brackets IPv6.
		return url.protocol === 'https:' && !url.hostname.startsWith('[') && !z.regexes.ipv4.test(url.hostname);
	});

export const PasskeyNameSchema = z.string().trim().min(1).max(80);

export const PasskeySchema = z.strictObject({
	id: Base64Schema,
	name: PasskeyNameSchema.or(z.literal('')),
	origin: PasskeyOriginSchema,
	createdAt: z.int().nonnegative(),
});

export type Passkey = z.infer<typeof PasskeySchema>;

export const PasskeyListSchema = z.strictObject({ items: z.array(PasskeySchema) });

export const PasskeyRegistrationOptionsSchema = z.strictObject({
	transaction: z.uuid(),
	options: z.custom<PublicKeyCredentialCreationOptionsJSON>((value) => ChallengeSchema.safeParse(value).success),
});

export const PasskeyAuthenticationOptionsSchema = z.strictObject({
	options: z.custom<PublicKeyCredentialRequestOptionsJSON>((value) => ChallengeSchema.safeParse(value).success),
});
