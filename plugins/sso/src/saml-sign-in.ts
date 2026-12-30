import { CacheProvider, Profile, SAML, ValidateInResponseTo } from '@node-saml/node-saml'
import { PluginDatabase, PluginRequest, ServerContext, SqlMigration } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { emailDomains } from './email-domains'
import { ssoErrors } from './errors'
import { LiveSaml, platformStore } from './platform-store'
import { samlConfig } from './saml-config'
import { SP_ENTITY_ID, ssoSettings } from './settings'
import { values } from './values'

function register({ ctx }: { ctx: ServerContext }): void {
    ctx.database.migrations(MIGRATIONS)
    ctx.http.route({
        method: 'GET',
        path: '/authn/saml/login',
        mount: 'api',
        access: 'public',
        rateLimit: { max: 60, timeWindowMs: 60_000 },
        handler: async (request) => ({ redirect: await loginUrl({ ctx, request }) }),
    })
    ctx.http.route({
        method: 'POST',
        path: '/authn/saml/acs',
        mount: 'api',
        access: 'public',
        rateLimit: { max: 60, timeWindowMs: 60_000 },
        handler: async (request) => ({ redirect: await consumeAssertion({ ctx, request }) }),
    })
    ctx.http.route({
        method: 'POST',
        path: '/authn/saml/discover',
        mount: 'api',
        access: 'public',
        rateLimit: { max: 20, timeWindowMs: 60_000 },
        handler: async (request) => ({ body: await discover({ ctx, request }) }),
    })
    ctx.jobs.every({
        id: 'saml-cache-cleanup',
        intervalMs: CLEANUP_INTERVAL_MS,
        handler: async () => {
            await ctx.database.query({ sql: `DELETE FROM "${CACHE_TABLE}" WHERE "expiresAt" <= now()` })
        },
    })
}

async function loginUrl({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<string> {
    const requested = values.queryValue({ request, name: 'platformId' })
    const platformId = requested ?? await ctx.auth.platformIdForRequest({ request })
    const saml = await liveSaml({ ctx, platformId })
    if (platformId === null || saml === null) {
        throw ssoErrors.conflict({ message: 'Single sign-on is not set up for this platform.' })
    }
    const client = await samlClient({ ctx, saml })
    return client.getAuthorizeUrlAsync(platformId, {})
}

async function consumeAssertion({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<string> {
    const parsed = AcsBody.safeParse(request.body)
    if (!parsed.success) {
        throw ssoErrors.invalidSamlResponse({ message: 'The request has no SAMLResponse.' })
    }
    const relayState = parsed.data.RelayState?.trim() ?? ''
    const platformId = PLATFORM_ID_PATTERN.test(relayState) ? relayState : await ctx.auth.platformIdForRequest({ request })
    const saml = await liveSaml({ ctx, platformId })
    if (platformId === null || saml === null) {
        throw ssoErrors.conflict({ message: 'Single sign-on is not set up for this platform.' })
    }
    const client = await samlClient({ ctx, saml })
    const { data, error } = await values.attempt(() => client.validatePostResponseAsync({
        SAMLResponse: parsed.data.SAMLResponse,
        ...(relayState.length === 0 ? {} : { RelayState: relayState }),
    }))
    if (error !== null || data.profile === null) {
        ctx.log.warn('Refused a SAML response', { platformId, reason: error?.message ?? 'no profile' })
        throw ssoErrors.invalidSamlResponse({ message: 'The SAML response could not be validated.' })
    }
    const person = personOf({ profile: data.profile, mapping: saml.attributeMapping })
    if (person === null) {
        throw ssoErrors.invalidSamlResponse({ message: 'The SAML response has no email address.' })
    }
    const emailDomain = person.email.split('@')[1] ?? ''
    const verified = await emailDomains.verifiedDomains({ executor: ctx.database, platformId })
    if (!verified.includes(emailDomain)) {
        ctx.log.warn('Refused a SAML sign-in outside the verified domains', { platformId, domain: emailDomain })
        throw ssoErrors.domainNotAllowed({ domain: emailDomain })
    }
    const { response } = await ctx.auth.completeExternalSignIn({
        provider: 'SAML',
        email: person.email,
        firstName: person.firstName,
        lastName: person.lastName,
        platformId,
        ip: request.ip,
    })
    return ctx.host.frontendUrl({ path: `/authenticate?response=${encodeURIComponent(JSON.stringify(response))}` })
}

async function discover({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<{ platformId: string | null }> {
    const parsed = DiscoverBody.safeParse(request.body)
    if (!parsed.success) {
        throw ssoErrors.invalidRequest({ message: 'Enter your organization domain.' })
    }
    const rows = await ctx.database.query({
        sql: `SELECT d."platformId" FROM "email_domain" d JOIN "platform" p ON p."id" = d."platformId"
            WHERE d."domain" = $1 AND d."verificationStatus" = 'VERIFIED' AND jsonb_typeof(p."federatedAuthProviders"->'saml') = 'object' LIMIT 1`,
        params: [parsed.data.domain],
    })
    const [row] = rows
    return { platformId: row === undefined ? null : values.text({ row, key: 'platformId' }) }
}

async function liveSaml({ ctx, platformId }: { ctx: ServerContext, platformId: string | null }): Promise<LiveSaml | null> {
    if (platformId === null) {
        return null
    }
    const platform = await platformStore.read({ executor: ctx.database, platformId, lock: false })
    return platform?.saml ?? null
}

async function samlClient({ ctx, saml }: { ctx: ServerContext, saml: LiveSaml }): Promise<SAML> {
    const { data: idp, error } = await values.attempt(() => samlConfig.resolve({ saml, outbound: ctx.outbound, cache: ctx.cache }))
    if (error !== null) {
        ctx.log.warn('The SAML identity provider metadata is unusable', { reason: error.message })
        throw ssoErrors.conflict({ message: error.message })
    }
    return new SAML({
        callbackUrl: ssoSettings.samlAcsUrl({ host: ctx.host }),
        entryPoint: idp.ssoUrl,
        issuer: SP_ENTITY_ID,
        audience: SP_ENTITY_ID,
        idpCert: idp.certificate,
        idpIssuer: idp.entityId ?? false,
        wantAssertionsSigned: true,
        wantAuthnResponseSigned: false,
        validateInResponseTo: ValidateInResponseTo.ifPresent,
        rejectReplayedAssertions: true,
        requestIdExpirationPeriodMs: REQUEST_TTL_MS,
        acceptedClockSkewMs: CLOCK_SKEW_MS,
        disableRequestedAuthnContext: true,
        cacheProvider: databaseCache({ database: ctx.database }),
    })
}

function databaseCache({ database }: { database: PluginDatabase }): CacheProvider {
    return {
        saveAsync: async (key, value) => {
            await database.query({
                sql: `INSERT INTO "${CACHE_TABLE}" ("key", "value", "expiresAt") VALUES ($1, $2, $3::timestamptz)
                    ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "expiresAt" = EXCLUDED."expiresAt"`,
                params: [key, value, new Date(Date.now() + REQUEST_TTL_MS).toISOString()],
            })
            return { value, createdAt: Date.now() }
        },
        getAsync: async (key) => {
            const [row] = await database.query({
                sql: `SELECT "value" FROM "${CACHE_TABLE}" WHERE "key" = $1 AND "expiresAt" > now()`,
                params: [key],
            })
            return row === undefined ? null : values.text({ row, key: 'value' })
        },
        removeAsync: async (key) => {
            if (key === null) {
                return null
            }
            const [row] = await database.query({
                sql: `DELETE FROM "${CACHE_TABLE}" WHERE "key" = $1 RETURNING "value"`,
                params: [key],
            })
            return row === undefined ? null : values.text({ row, key: 'value' })
        },
        consumeAsync: async (key) => {
            const [row] = await database.query({
                sql: `DELETE FROM "${CACHE_TABLE}" WHERE "key" = $1 AND "expiresAt" > now() RETURNING "value"`,
                params: [key],
            })
            return row === undefined ? null : values.text({ row, key: 'value' })
        },
        saveIfAbsentAsync: async (key, value, expiresAtMs) => {
            const saved = await database.query({
                sql: `INSERT INTO "${CACHE_TABLE}" ("key", "value", "expiresAt") VALUES ($1, $2, $3::timestamptz)
                    ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "expiresAt" = EXCLUDED."expiresAt"
                    WHERE "${CACHE_TABLE}"."expiresAt" <= now()
                    RETURNING "key"`,
                params: [key, value, new Date(expiresAtMs).toISOString()],
            })
            return saved.length > 0
        },
    }
}

function personOf({ profile, mapping }: { profile: Profile, mapping: LiveSaml['attributeMapping'] }): SamlPerson | null {
    const nameId = profile.nameID.includes('@') ? profile.nameID : null
    const email = attribute({ profile, names: [mapping?.email, ...EMAIL_ATTRIBUTES] }) ?? nameId
    if (email === null || !email.includes('@')) {
        return null
    }
    return {
        email: email.trim().toLowerCase(),
        firstName: attribute({ profile, names: [mapping?.firstName, ...FIRST_NAME_ATTRIBUTES] }) ?? '',
        lastName: attribute({ profile, names: [mapping?.lastName, ...LAST_NAME_ATTRIBUTES] }) ?? '',
    }
}

function attribute({ profile, names }: { profile: Profile, names: (string | undefined)[] }): string | null {
    for (const name of names) {
        if (name === undefined) {
            continue
        }
        const value = profile[name]
        const first = Array.isArray(value) ? value.find((item): item is string => typeof item === 'string') : value
        if (typeof first === 'string' && first.trim().length > 0) {
            return first.trim()
        }
    }
    return null
}

export const samlSignIn = {
    register,
}

const CACHE_TABLE = 'librepieces_sso_saml_cache'
const REQUEST_TTL_MS = 10 * 60 * 1000
const CLOCK_SKEW_MS = 60 * 1000
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000
const PLATFORM_ID_PATTERN = /^[A-Za-z0-9]{21}$/
const EMAIL_ATTRIBUTES = ['email', 'mail', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress', 'urn:oid:0.9.2342.19200300.100.1.3']
const FIRST_NAME_ATTRIBUTES = ['firstName', 'givenName', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname', 'urn:oid:2.5.4.42']
const LAST_NAME_ATTRIBUTES = ['lastName', 'surname', 'sn', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname', 'urn:oid:2.5.4.4']

const MIGRATIONS: SqlMigration[] = [
    {
        id: '001-saml-cache',
        up: `CREATE TABLE IF NOT EXISTS "${CACHE_TABLE}" ("key" text PRIMARY KEY, "value" text NOT NULL, "expiresAt" timestamp with time zone NOT NULL)`,
    },
    {
        id: '002-saml-cache-expires-at',
        up: `CREATE INDEX IF NOT EXISTS "idx_${CACHE_TABLE}_expires_at" ON "${CACHE_TABLE}" ("expiresAt")`,
    },
]

const AcsBody = z.object({
    SAMLResponse: z.string().min(1),
    RelayState: z.string().optional(),
})

const DiscoverBody = z.object({
    domain: z.string().trim().toLowerCase().min(3).max(253),
    captchaToken: z.string().optional(),
})

type SamlPerson = {
    email: string
    firstName: string
    lastName: string
}
