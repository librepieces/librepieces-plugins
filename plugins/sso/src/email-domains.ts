import { randomBytes } from 'node:crypto'
import { promises as dns } from 'node:dns'
import { DomainDirectory, PluginDatabase, PluginLogger, PluginRequest, Row, ServerContext, SqlExecutor } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { ssoErrors } from './errors'
import { platformStore } from './platform-store'
import { ssoProviderStore } from './sso-provider-store'
import { values } from './values'

function register({ ctx }: { ctx: ServerContext }): void {
    ctx.http.route({
        method: 'GET',
        path: '/email-domains',
        mount: 'api',
        access: 'platform-admin',
        handler: async (request) => ({ body: await list({ database: ctx.database, platformId: values.platformOf({ request }) }) }),
    })
    ctx.http.route({
        method: 'POST',
        path: '/email-domains',
        mount: 'api',
        access: 'platform-admin',
        handler: async (request) => ({ status: 201, body: await add({ ctx, request }) }),
    })
    ctx.http.route({
        method: 'POST',
        path: '/email-domains/:id/verify',
        mount: 'api',
        access: 'platform-admin',
        rateLimit: { max: 30, timeWindowMs: 60_000 },
        handler: async (request) => ({ body: await verify({ ctx, request }) }),
    })
    ctx.http.route({
        method: 'DELETE',
        path: '/email-domains/:id',
        mount: 'api',
        access: 'platform-admin',
        handler: async (request) => {
            await remove({ ctx, request })
            return { status: 200, body: null }
        },
    })
    ctx.jobs.every({
        id: 'expire-pending-email-domains',
        intervalMs: EXPIRY_INTERVAL_MS,
        handler: async () => expirePending({ database: ctx.database, log: ctx.log }),
    })
}

function directory({ database }: { database: PluginDatabase }): DomainDirectory {
    return {
        verifiedDomains: async ({ platformId }) => verifiedDomains({ executor: database, platformId }),
        platformForDomain: async ({ domain }) => {
            const [row] = await database.query({
                sql: 'SELECT "platformId" FROM "email_domain" WHERE "domain" = $1 AND "verificationStatus" = $2 LIMIT 1',
                params: [domain.toLowerCase(), VERIFIED],
            })
            return row === undefined ? null : values.text({ row, key: 'platformId' })
        },
    }
}

async function verifiedDomains({ executor, platformId }: { executor: SqlExecutor, platformId: string }): Promise<string[]> {
    const rows = await executor.query({
        sql: 'SELECT "domain" FROM "email_domain" WHERE "platformId" = $1 AND "verificationStatus" = $2 ORDER BY "created" ASC',
        params: [platformId, VERIFIED],
    })
    return rows.map((row) => values.text({ row, key: 'domain' }))
}

async function list({ database, platformId }: { database: PluginDatabase, platformId: string }): Promise<EmailDomainWithUsage[]> {
    const rows = await database.query({
        sql: `SELECT d."id", d."created", d."updated", d."platformId", d."domain", d."verificationStatus", d."verificationRecordValue",
            (SELECT count(*) FROM "user" u JOIN "user_identity" i ON i."id" = u."identityId"
                WHERE u."platformId" = d."platformId" AND lower(split_part(i."email", '@', 2)) = d."domain") AS "peopleCount"
            FROM "email_domain" d WHERE d."platformId" = $1 ORDER BY d."created" ASC`,
        params: [platformId],
    })
    return rows.map((row) => ({
        ...toEmailDomain({ row }),
        verificationRecordName: recordName({ domain: values.text({ row, key: 'domain' }) }),
        peopleCount: values.count({ row, key: 'peopleCount' }),
    }))
}

async function add({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<EmailDomain> {
    const platformId = values.platformOf({ request })
    const parsed = AddEmailDomainBody.safeParse(request.body)
    if (!parsed.success) {
        throw ssoErrors.invalidRequest({ message: 'Enter a public domain name, for example acme.com.' })
    }
    const domain = parsed.data.domain
    const existing = await ctx.database.query({
        sql: 'SELECT "platformId", "verificationStatus" FROM "email_domain" WHERE "domain" = $1',
        params: [domain],
    })
    if (existing.some((row) => values.text({ row, key: 'platformId' }) === platformId)) {
        throw ssoErrors.conflict({ message: 'This domain is already added.' })
    }
    if (existing.some((row) => values.text({ row, key: 'verificationStatus' }) === VERIFIED)) {
        throw ssoErrors.conflict({ message: 'Another platform already verified this domain.' })
    }
    const { data, error } = await values.attempt(() => ctx.database.query({
        sql: `INSERT INTO "email_domain" ("id", "created", "updated", "platformId", "domain", "verificationStatus", "verificationRecordValue")
            VALUES ($1, now(), now(), $2, $3, $4, $5) RETURNING *`,
        params: [ctx.ids.newId(), platformId, domain, PENDING, `${RECORD_VALUE_PREFIX}${randomBytes(24).toString('hex')}`],
    }))
    const [row] = data ?? []
    if (error !== null || row === undefined) {
        throw ssoErrors.conflict({ message: 'This domain is already added.' })
    }
    return toEmailDomain({ row })
}

async function verify({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<EmailDomain> {
    const platformId = values.platformOf({ request })
    const id = request.params.id ?? ''
    const row = await findOwn({ executor: ctx.database, platformId, id, lock: false })
    if (row === null) {
        throw ssoErrors.notFound({ entityType: 'email_domain', entityId: id })
    }
    const current = toEmailDomain({ row })
    if (current.verificationStatus === VERIFIED) {
        return current
    }
    const found = await txtRecordExists({ name: recordName({ domain: current.domain }), value: current.verificationRecordValue, log: ctx.log })
    if (!found) {
        return current
    }
    const elsewhere = await ctx.database.query({
        sql: 'SELECT 1 FROM "email_domain" WHERE "domain" = $1 AND "verificationStatus" = $2 AND "platformId" <> $3 LIMIT 1',
        params: [current.domain, VERIFIED, platformId],
    })
    if (elsewhere.length > 0) {
        throw ssoErrors.conflict({ message: 'Another platform already verified this domain.' })
    }
    const { data, error } = await values.attempt(() => ctx.database.query({
        sql: 'UPDATE "email_domain" SET "verificationStatus" = $1, "updated" = now() WHERE "id" = $2 AND "platformId" = $3 RETURNING *',
        params: [VERIFIED, id, platformId],
    }))
    const [updated] = data ?? []
    if (error !== null || updated === undefined) {
        throw ssoErrors.conflict({ message: 'Another platform already verified this domain.' })
    }
    ctx.log.info('Email domain verified', { platformId, domain: current.domain })
    return toEmailDomain({ row: updated })
}

async function remove({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<void> {
    const platformId = values.platformOf({ request })
    const id = request.params.id ?? ''
    await ctx.database.transaction(async (tx) => {
        const platform = await platformStore.read({ executor: tx, platformId, lock: true })
        const row = await findOwn({ executor: tx, platformId, id, lock: true })
        if (platform === null || row === null) {
            throw ssoErrors.notFound({ entityType: 'email_domain', entityId: id })
        }
        const domain = toEmailDomain({ row })
        const othersVerified = (await verifiedDomains({ executor: tx, platformId })).filter((candidate) => candidate !== domain.domain)
        const turnsSamlOff = domain.verificationStatus === VERIFIED && othersVerified.length === 0
        if (turnsSamlOff) {
            const provider = await ssoProviderStore.findLive({ executor: tx, platformId, lock: true })
            if (provider !== null && provider.status === 'ENABLED') {
                if (!platformStore.hasOtherWorkingMethod({ platform, host: ctx.host })) {
                    throw ssoErrors.conflict({ message: ONLY_METHOD_LEFT })
                }
                await ssoProviderStore.setStatus({ executor: tx, platformId, id: provider.id, status: 'DISABLED' })
                await platformStore.writeLiveSaml({ executor: tx, platformId, saml: null })
            }
        }
        await tx.query({ sql: 'DELETE FROM "email_domain" WHERE "id" = $1 AND "platformId" = $2', params: [id, platformId] })
    })
}

async function expirePending({ database, log }: { database: PluginDatabase, log: PluginLogger }): Promise<void> {
    const removed = await database.query({
        sql: 'DELETE FROM "email_domain" WHERE "verificationStatus" = $1 AND "created" < now() - interval \'7 days\' RETURNING "id"',
        params: [PENDING],
    })
    if (removed.length > 0) {
        log.info('Dropped email domains not verified within 7 days', { count: removed.length })
    }
}

async function findOwn({ executor, platformId, id, lock }: { executor: SqlExecutor, platformId: string, id: string, lock: boolean }): Promise<Row | null> {
    const [row] = await executor.query({
        sql: lock ? `${SELECT_OWN} FOR UPDATE` : SELECT_OWN,
        params: [id, platformId],
    })
    return row ?? null
}

async function txtRecordExists({ name, value, log }: { name: string, value: string, log: PluginLogger }): Promise<boolean> {
    const resolver = new dns.Resolver({ timeout: DNS_TIMEOUT_MS, tries: 2 })
    const { data, error } = await values.attempt(() => resolver.resolveTxt(name))
    if (error !== null) {
        log.debug('TXT record lookup found nothing', { name, error: error.message })
        return false
    }
    return data.some((chunks) => chunks.join('').trim() === value)
}

function recordName({ domain }: { domain: string }): string {
    return `${RECORD_NAME_PREFIX}.${domain}`
}

function toEmailDomain({ row }: { row: Row }): EmailDomain {
    return {
        id: values.text({ row, key: 'id' }),
        created: values.text({ row, key: 'created' }),
        updated: values.text({ row, key: 'updated' }),
        platformId: values.text({ row, key: 'platformId' }),
        domain: values.text({ row, key: 'domain' }),
        verificationStatus: values.text({ row, key: 'verificationStatus' }) === VERIFIED ? VERIFIED : PENDING,
        verificationRecordValue: values.text({ row, key: 'verificationRecordValue' }),
    }
}

export const emailDomains = {
    register,
    directory,
    verifiedDomains,
}

const SELECT_OWN = 'SELECT * FROM "email_domain" WHERE "id" = $1 AND "platformId" = $2'
const VERIFIED = 'VERIFIED'
const PENDING = 'PENDING_VERIFICATION'
const RECORD_NAME_PREFIX = '_librepieces-verification'
const RECORD_VALUE_PREFIX = 'librepieces-domain-verification='
const DNS_TIMEOUT_MS = 5_000
const EXPIRY_INTERVAL_MS = 60 * 60 * 1000
const DOMAIN_PATTERN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/

const AddEmailDomainBody = z.object({
    domain: z.string().trim().toLowerCase().max(253).regex(DOMAIN_PATTERN),
})

export const ONLY_METHOD_LEFT = 'This is the only way left to sign in. Turn on another sign-in method first.'

export type EmailDomain = {
    id: string
    created: string
    updated: string
    platformId: string
    domain: string
    verificationStatus: 'VERIFIED' | 'PENDING_VERIFICATION'
    verificationRecordValue: string
}

export type EmailDomainWithUsage = EmailDomain & {
    verificationRecordName: string
    peopleCount: number
}
