import { parseCookie } from 'cookie';
import { HttpFailure, type PluginContextApi } from 'nexus-terminal/node';
import type { z } from 'zod';
import {
	EmptySchema,
	OidcAuthorizationSchema,
	OidcBindingAuthorizationSchema,
	OidcBindingFinishSchema,
	OidcBindingInputSchema,
	OidcFinishSchema,
	OidcStartSchema,
	OidcStatusSchema,
	oidcCallbackPath,
	oidcFlowLifetime,
} from '../shared/oidc-http-types.js';
import type { OidcService } from './oidc-service.js';

const cookieAttributes = { httpOnly: true, sameSite: 'lax' } as const;

function loginCookie(state: string) {
	return `nexus.oidc.${state}`;
}

export function registerOidcHttp(context: PluginContextApi, service: OidcService) {
	if (!context.authMethods) throw new Error('OIDC_AUTH_METHOD_UNAVAILABLE');

	const status = (): z.output<typeof OidcStatusSchema> => ({
		config: service.config,
		callbackPath: oidcCallbackPath,
	});

	const method = context.authMethods.register({
		id: 'oidc',
		label: 'oidc',
		routes: [
			{
				method: 'post',
				path: '/start',
				input: OidcStartSchema,
				output: OidcAuthorizationSchema,

				async handler({ origin }: z.output<typeof OidcStartSchema>, signal, request) {
					const { authorizationUrl, transaction, state } = await service.start(origin, signal);
					request.setCookie(loginCookie(state), transaction, {
						...cookieAttributes,
						path: finishPath,
						secure: origin.startsWith('https:'),
						maxAge: oidcFlowLifetime,
					});
					return { authorizationUrl };
				},
			},
			{
				method: 'post',
				path: '/finish',
				input: OidcFinishSchema,
				output: EmptySchema,

				async handler({ query }: z.output<typeof OidcFinishSchema>, signal, request) {
					const states = new URLSearchParams(query).getAll('state');
					const [state] = states;
					const name =
						states.length === 1 && state && /^[\w-]{43}$/u.test(state) ? loginCookie(state) : undefined;
					const transaction = name && parseCookie(request.cookieHeader ?? '')[name];
					const verified = name ? await service.verify(transaction, query, signal) : undefined;
					if (!name || !verified) {
						context.app.log.report({ level: 'warn', code: 'OIDC_LOGIN_FAILED' });
						throw new HttpFailure(401, 'OIDC_LOGIN_FAILED');
					}
					const { origin, revision } = verified;
					service.assertCurrent(revision);
					request.setCookie(name, '', {
						...cookieAttributes,
						path: finishPath,
						secure: origin.startsWith('https:'),
						maxAge: 0,
					});
					await request.completeLogin();
					service.assertCurrent(revision);
					return {};
				},
			},
		],
	});
	const finishPath = method.baseURL + 'finish';

	context.app.http.register([
		{
			method: 'post',
			path: '/binding/start',
			input: OidcBindingInputSchema,
			output: OidcBindingAuthorizationSchema,

			handler: (input: z.output<typeof OidcBindingInputSchema>, signal) => service.startBinding(input, signal),
		},
		{
			method: 'post',
			path: '/binding/finish',
			input: OidcBindingFinishSchema,
			output: OidcStatusSchema,

			async handler({ transaction, query }: z.output<typeof OidcBindingFinishSchema>, signal) {
				await service.finishBinding(transaction, query, signal);
				return status();
			},
		},
		{
			method: 'get',
			path: '/configuration',
			input: EmptySchema,
			output: OidcStatusSchema,

			handler: status,
		},
		{
			method: 'delete',
			path: '/configuration',
			input: EmptySchema,
			output: OidcStatusSchema,

			async handler(_input, signal) {
				await service.remove(signal);
				return status();
			},
		},
	]);
}
