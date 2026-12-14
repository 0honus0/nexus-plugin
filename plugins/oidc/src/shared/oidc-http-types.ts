import { z } from 'zod';

export const EmptySchema = z.strictObject({});

export const oidcCallbackPath = '/login/oidc/callback';

export const oidcFlowLifetime = 300_000;

export const OidcOriginSchema = z
	.string()
	.max(512)
	.refine((value) => {
		const url = URL.parse(value);
		return (
			url?.origin === value &&
			(url.protocol === 'https:' ||
				(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
		);
	});

export const OidcHttpsUrlSchema = z
	.string()
	.max(2048)
	.refine((value) => {
		const url = URL.parse(value);
		return url?.protocol === 'https:' && !url.username && !url.password && !url.hash;
	});

export const OidcAuthMethodSchema = z.enum(['client_secret_basic', 'client_secret_post', 'none']);

export const OidcSubjectSchema = z
	.string()
	.min(1)
	.max(255)
	.regex(/^[\x20-\x7E]+$/u);

// URL.search and URL.hash also return an empty string for a bare '?' or '#'.
const OidcIssuerSchema = OidcHttpsUrlSchema.refine((value) => !value.includes('?') && !value.includes('#'));

const discoverySuffix = '/.well-known/openid-configuration';

export const OidcIssuerInputSchema = z
	.string()
	.trim()
	.pipe(OidcIssuerSchema)
	.transform((value) => {
		if (value.endsWith(discoverySuffix) && new URL(value).pathname.endsWith(discoverySuffix))
			return value.slice(0, -discoverySuffix.length);
		return value;
	});

export const OidcConfigSchema = z.strictObject({
	issuer: OidcIssuerSchema,
	clientId: z.string().trim().min(1).max(255),
	subject: OidcSubjectSchema,
	origin: OidcOriginSchema,
	authMethod: OidcAuthMethodSchema,
});

export const OidcBindingInputSchema = OidcConfigSchema.omit({ subject: true }).extend({
	issuer: OidcIssuerInputSchema,
	clientSecret: z
		.string()
		.refine((value) => new TextEncoder().encode(value).length <= 4096)
		.optional(),
});

export type OidcBindingInput = z.infer<typeof OidcBindingInputSchema>;

export const OidcStatusSchema = z.strictObject({
	revision: z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/u),
	config: OidcConfigSchema.nullable(),
	callbackPath: z.literal(oidcCallbackPath),
});

export type OidcStatus = z.infer<typeof OidcStatusSchema>;

export const OidcAuthorizationSchema = z.strictObject({ authorizationUrl: OidcHttpsUrlSchema });

export const OidcBindingAuthorizationSchema = OidcAuthorizationSchema.extend({ transaction: z.uuid() });

export const OidcFinishSchema = z.strictObject({ query: z.string().max(8192) });
