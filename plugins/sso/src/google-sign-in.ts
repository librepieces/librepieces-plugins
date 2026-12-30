import { PluginRequest, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { ssoErrors } from './errors'
import { platformStore } from './platform-store'
import { GoogleClient, ssoSettings } from './settings'
import { values } from './values'

function register({ ctx }: { ctx: ServerContext }): void {
    ctx.http.route({
        method: 'GET',
        path: '/authn/federated/login',
        mount: 'api',
        access: 'public',
        handler: async (request) => ({ body: { loginUrl: loginUrl({ ctx, request }) } }),
    })
    ctx.http.route({
        method: 'POST',
        path: '/authn/federated/claim',
        mount: 'api',
        access: 'public',
        rateLimit: { max: 20, timeWindowMs: 60_000 },
        handler: async (request) => ({ body: await claim({ ctx, request }) }),
    })
}

function loginUrl({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): string {
    if (values.queryValue({ request, name: 'providerName' }) !== GOOGLE_PROVIDER) {
        throw ssoErrors.invalidRequest({ message: 'Unknown sign-in provider.' })
    }
    const client = requireClient({ ctx })
    const url = new URL(GOOGLE_AUTHORIZE_URL)
    url.searchParams.set('client_id', client.clientId)
    url.searchParams.set('redirect_uri', ssoSettings.googleRedirectUrl({ host: ctx.host }))
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('scope', 'openid email profile')
    url.searchParams.set('prompt', 'select_account')
    return url.toString()
}

async function claim({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<Record<string, unknown>> {
    const parsed = ClaimBody.safeParse(request.body)
    if (!parsed.success) {
        throw ssoErrors.invalidRequest({ message: 'Unknown sign-in provider.' })
    }
    const client = requireClient({ ctx })
    const claims = await exchangeCode({ ctx, client, code: parsed.data.code })
    const platformId = await ctx.auth.platformIdForRequest({ request })
    if (platformId !== null) {
        const platform = await platformStore.read({ executor: ctx.database, platformId, lock: false })
        if (platform !== null && !platform.googleAuthEnabled) {
            throw ssoErrors.signInMethodNotAllowed()
        }
    }
    const { response } = await ctx.auth.completeExternalSignIn({
        provider: 'GOOGLE',
        email: claims.email.toLowerCase(),
        firstName: claims.given_name ?? '',
        lastName: claims.family_name ?? '',
        imageUrl: claims.picture ?? null,
        platformId,
        ip: request.ip,
    })
    return response
}

async function exchangeCode({ ctx, client, code }: { ctx: ServerContext, client: GoogleClient, code: string }): Promise<GoogleIdToken> {
    const { data: response, error } = await values.attempt(() => ctx.outbound.request({
        method: 'POST',
        url: GOOGLE_TOKEN_URL,
        form: {
            code,
            client_id: client.clientId,
            client_secret: client.clientSecret,
            redirect_uri: ssoSettings.googleRedirectUrl({ host: ctx.host }),
            grant_type: 'authorization_code',
        },
    }))
    if (error !== null || response.status !== 200) {
        ctx.log.warn('Google refused the sign-in code', { status: response?.status ?? null, reason: error?.message ?? null })
        throw ssoErrors.invalidCredentials()
    }
    const token = TokenResponse.safeParse(values.attemptSync(() => response.json()).data)
    if (!token.success) {
        throw ssoErrors.invalidCredentials()
    }
    const claims = GoogleIdToken.safeParse(values.attemptSync(() => decodeJwtPayload({ jwt: token.data.id_token })).data)
    if (!claims.success || !isTrusted({ claims: claims.data, client })) {
        ctx.log.warn('Refused a Google ID token')
        throw ssoErrors.invalidCredentials()
    }
    return claims.data
}

function isTrusted({ claims, client }: { claims: GoogleIdToken, client: GoogleClient }): boolean {
    return GOOGLE_ISSUERS.includes(claims.iss)
        && claims.aud === client.clientId
        && claims.exp * 1000 > Date.now()
        && (claims.email_verified === true || claims.email_verified === 'true')
}

function decodeJwtPayload({ jwt }: { jwt: string }): unknown {
    const payload = jwt.split('.')[1]
    if (payload === undefined) {
        throw new Error('Malformed ID token')
    }
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
}

function requireClient({ ctx }: { ctx: ServerContext }): GoogleClient {
    const client = ssoSettings.google({ host: ctx.host })
    if (client === null) {
        throw ssoErrors.conflict({ message: 'Google sign-in is not set up: set AP_GOOGLE_CLIENT_ID and AP_GOOGLE_CLIENT_SECRET.' })
    }
    return client
}

export const googleSignIn = {
    register,
}

const GOOGLE_PROVIDER = 'google'
const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com']

const ClaimBody = z.object({
    providerName: z.literal(GOOGLE_PROVIDER),
    code: z.string().min(1).max(4096),
})

const TokenResponse = z.object({
    id_token: z.string().min(1),
})

const GoogleIdToken = z.object({
    iss: z.string(),
    aud: z.string(),
    exp: z.number(),
    email: z.string().min(3),
    email_verified: z.union([z.boolean(), z.string()]),
    given_name: z.string().optional(),
    family_name: z.string().optional(),
    picture: z.string().optional(),
})

type GoogleIdToken = z.infer<typeof GoogleIdToken>
