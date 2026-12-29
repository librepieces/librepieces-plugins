import { AgentHandlers, AgentPersonalizationRef, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { db } from './db'
import { http } from './http'

export const personalization = {
    register({ ctx }: { ctx: ServerContext }): void {
        ctx.http.route({
            method: 'GET',
            path: '/agents/personalization',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { userId, platformId } = http.user(request)
                return { body: await view({ ctx, platformId, userId }) }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/agents/personalization',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { userId, platformId } = http.user(request)
                const body = http.body({ schema: UpsertRequest, request })
                await start({ ctx, platformId, userId, website: nonEmpty({ value: body.website }), role: nonEmpty({ value: body.role }), personalize: body.personalize })
                return { body: await view({ ctx, platformId, userId }) }
            },
        })
    },

    handlers({ ctx }: { ctx: ServerContext }): AgentHandlers {
        return {
            personalizationConfig: async (input) => {
                if (input.researchToken === null) {
                    return null
                }
                const claimed = await ctx.database.query({
                    sql: `UPDATE "chat_personalization" SET "status" = 'RESEARCHING', "updated" = now()
                          WHERE "platformId" = $1 AND "researchToken" = $2 AND "status" = 'PENDING'
                            AND (($3 = 'company' AND "userId" IS NULL) OR ($3 = 'user' AND "userId" = $4) OR ($3 = 'company' AND "userId" = $4))
                          RETURNING "userId"`,
                    params: [input.platformId, input.researchToken, input.scope, input.userId],
                })
                const ownRow = input.scope === 'company' ? claimed.some((row) => row.userId === null) : claimed.length > 0
                if (!ownRow) {
                    return null
                }
                const [company, mine, user, platform] = await Promise.all([
                    companyRow({ ctx, platformId: input.platformId }),
                    userRow({ ctx, platformId: input.platformId, userId: input.userId }),
                    ctx.database.query({
                        sql: 'SELECT ui."email", ui."firstName", ui."lastName" FROM "user" u JOIN "user_identity" ui ON ui."id" = u."identityId" WHERE u."id" = $1 AND u."platformId" = $2',
                        params: [input.userId, input.platformId],
                    }),
                    ctx.database.query({ sql: 'SELECT "name" FROM "platform" WHERE "id" = $1', params: [input.platformId] }),
                ])
                const [profile] = user
                const [platformRow] = platform
                return {
                    projectId: null,
                    user: {
                        firstName: profile === undefined ? '' : db.str(profile, 'firstName'),
                        lastName: profile === undefined ? '' : db.str(profile, 'lastName'),
                        email: profile === undefined ? '' : db.str(profile, 'email'),
                    },
                    platformName: platformRow === undefined ? '' : db.str(platformRow, 'name'),
                    website: company === null ? null : db.nullableStr(company, 'domain'),
                    companyText: company === null ? null : db.nullableStr(company, 'companyText'),
                    role: mine === null ? null : db.nullableStr(mine, 'role'),
                    companyProfile: company === null ? null : db.record(company.profile),
                }
            },
            personalizationPrefillConfig: async (input) => {
                const [row] = await ctx.database.query({
                    sql: 'SELECT ui."email" FROM "user" u JOIN "user_identity" ui ON ui."id" = u."identityId" WHERE u."id" = $1 AND u."platformId" = $2',
                    params: [input.userId, input.platformId],
                })
                return { email: row === undefined ? null : db.nullableStr(row, 'email'), apolloApiKey: null }
            },
            savePersonalizationResult: async (input) => {
                if (input.researchToken === null) {
                    return
                }
                await ctx.database.query({
                    sql: `UPDATE "chat_personalization" SET "status" = $3, "profile" = $4::jsonb, "useCases" = $5::jsonb, "updated" = now()
                          WHERE "platformId" = $1 AND "researchToken" = $2 AND ("userId" = $6 OR ($7 = 'company' AND "userId" IS NULL))`,
                    params: [input.platformId, input.researchToken, input.status, nullableJson({ value: input.profile }), nullableJson({ value: input.useCases }), input.userId, input.scope],
                })
                emitProgress({ ctx, input, phase: 'done', message: '', done: true, result: await view({ ctx, platformId: input.platformId, userId: input.userId }) })
            },
            savePersonalizationPrefill: async (input) => {
                const prefill = { role: input.role, confidence: input.confidence }
                await ctx.cache.set({ key: prefillKey({ platformId: input.platformId, userId: input.userId }), value: JSON.stringify(prefill), ttlSeconds: PREFILL_TTL_SECONDS })
                ctx.agents.emitPersonalizationProgress({ userId: input.userId, event: { platformId: input.platformId, scope: 'user', phase: 'prefill', message: '', done: false, prefill } })
            },
            sendPersonalizationProgress: async (input) => {
                emitProgress({ ctx, input, phase: input.phase, message: input.message, done: false, result: undefined })
            },
        }
    },

    async sweep({ ctx }: { ctx: ServerContext }): Promise<void> {
        await ctx.database.query({
            sql: 'UPDATE "chat_personalization" SET "status" = \'FAILED\', "updated" = now() WHERE "status" IN (\'PENDING\', \'RESEARCHING\') AND "updated" < now() - interval \'15 minutes\'',
        })
    },
}

async function start({ ctx, platformId, userId, website, role, personalize }: { ctx: ServerContext, platformId: string, userId: string, website: string | null, role: string | null, personalize: boolean }): Promise<void> {
    if (!personalize) {
        await upsertUserRow({ ctx, platformId, userId, role, status: 'SKIPPED', researchToken: null })
        return
    }
    const company = await companyRow({ ctx, platformId })
    const companyStatus = company === null ? null : db.str(company, 'status')
    const knownWebsite = company === null ? null : db.nullableStr(company, 'domain')
    const mine = await userRow({ ctx, platformId, userId })
    const effectiveRole = role ?? (mine === null ? null : db.nullableStr(mine, 'role'))
    const researchToken = ctx.ids.newId()
    const companyBusy = companyStatus === 'PENDING' || companyStatus === 'RESEARCHING'
    if (companyStatus === 'READY' && (website === null || website === knownWebsite)) {
        await upsertUserRow({ ctx, platformId, userId, role: effectiveRole, status: 'PENDING', researchToken })
        await enqueue({ ctx, platformId, userId, scope: 'user', website: null, companyText: null, role: effectiveRole, researchToken })
        return
    }
    if (companyBusy && (website === null || website === knownWebsite)) {
        await upsertUserRow({ ctx, platformId, userId, role: effectiveRole, status: 'PENDING', researchToken: company === null ? null : db.nullableStr(company, 'researchToken') })
        return
    }
    const companyText = website === null ? await companyFromPlatformName({ ctx, platformId }) : null
    if (website === null && companyText === null) {
        throw http.invalid({ message: 'Tell us your company website to personalize the chat' })
    }
    await ctx.database.query({
        sql: `INSERT INTO "chat_personalization" ("id", "created", "updated", "platformId", "userId", "domain", "companyText", "role", "status", "researchToken", "profile", "useCases")
              VALUES ($1, now(), now(), $2, NULL, $3, $4, NULL, 'PENDING', $5, NULL, NULL)
              ON CONFLICT ("platformId") WHERE "userId" IS NULL
              DO UPDATE SET "domain" = EXCLUDED."domain", "companyText" = EXCLUDED."companyText", "status" = 'PENDING', "researchToken" = EXCLUDED."researchToken", "profile" = NULL, "useCases" = NULL, "updated" = now()`,
        params: [ctx.ids.newId(), platformId, website, companyText, researchToken],
    })
    await upsertUserRow({ ctx, platformId, userId, role: effectiveRole, status: 'PENDING', researchToken })
    await enqueue({ ctx, platformId, userId, scope: 'company', website, companyText, role: effectiveRole, researchToken })
}

async function enqueue({ ctx, platformId, userId, scope, website, companyText, role, researchToken }: { ctx: ServerContext, platformId: string, userId: string, scope: 'company' | 'user', website: string | null, companyText: string | null, role: string | null, researchToken: string }): Promise<void> {
    try {
        await ctx.agents.enqueuePersonalization({ job: { platformId, projectId: null, userId, scope, website, companyText, role, prefillOnly: false, researchToken } })
    }
    catch (error) {
        await ctx.database.query({ sql: 'UPDATE "chat_personalization" SET "status" = \'FAILED\', "updated" = now() WHERE "platformId" = $1 AND "researchToken" = $2', params: [platformId, researchToken] })
        throw error
    }
}

async function upsertUserRow({ ctx, platformId, userId, role, status, researchToken }: { ctx: ServerContext, platformId: string, userId: string, role: string | null, status: string, researchToken: string | null }): Promise<void> {
    await ctx.database.query({
        sql: `INSERT INTO "chat_personalization" ("id", "created", "updated", "platformId", "userId", "domain", "companyText", "role", "status", "researchToken", "profile", "useCases")
              VALUES ($1, now(), now(), $2, $3, NULL, NULL, $4, $5, $6, NULL, NULL)
              ON CONFLICT ("platformId", "userId") WHERE "userId" IS NOT NULL
              DO UPDATE SET "role" = EXCLUDED."role", "status" = EXCLUDED."status", "researchToken" = EXCLUDED."researchToken", "updated" = now()`,
        params: [ctx.ids.newId(), platformId, userId, role, status, researchToken],
    })
}

async function companyRow({ ctx, platformId }: { ctx: ServerContext, platformId: string }): Promise<Row | null> {
    const [row] = await ctx.database.query({ sql: 'SELECT * FROM "chat_personalization" WHERE "platformId" = $1 AND "userId" IS NULL', params: [platformId] })
    return row ?? null
}

async function userRow({ ctx, platformId, userId }: { ctx: ServerContext, platformId: string, userId: string }): Promise<Row | null> {
    const [row] = await ctx.database.query({ sql: 'SELECT * FROM "chat_personalization" WHERE "platformId" = $1 AND "userId" = $2', params: [platformId, userId] })
    return row ?? null
}

async function companyFromPlatformName({ ctx, platformId }: { ctx: ServerContext, platformId: string }): Promise<string | null> {
    const [row] = await ctx.database.query({ sql: 'SELECT "name" FROM "platform" WHERE "id" = $1', params: [platformId] })
    const name = row === undefined ? '' : db.str(row, 'name').trim()
    if (name.length === 0 || name === FALLBACK_PLATFORM_NAME || PERSONAL_PLATFORM_NAME_SUFFIX.test(name)) {
        return null
    }
    return name
}

async function view({ ctx, platformId, userId }: { ctx: ServerContext, platformId: string, userId: string }): Promise<PersonalizationView> {
    const [company, mine, prefillRaw] = await Promise.all([
        companyRow({ ctx, platformId }),
        userRow({ ctx, platformId, userId }),
        ctx.cache.get({ key: prefillKey({ platformId, userId }) }),
    ])
    const companyStatus = company === null ? 'UNSET' : db.str(company, 'status')
    const personalStatus = mine === null ? 'UNSET' : db.str(mine, 'status')
    const companyUseCases = company === null ? [] : db.list(company, 'useCases')
    const companyProfile = company === null ? null : db.record(company.profile)
    const base = {
        personalStatus,
        companyInput: company === null ? null : db.nullableStr(company, 'domain') ?? db.nullableStr(company, 'companyText'),
        roleInput: mine === null ? null : db.nullableStr(mine, 'role'),
        prefill: parsedPrefill({ raw: prefillRaw }),
    }
    if (mine !== null && personalStatus === 'READY') {
        return { ...base, status: 'READY', scope: 'user', useCases: db.list(mine, 'useCases'), profile: db.record(mine.profile) ?? companyProfile }
    }
    if (personalStatus === 'PENDING' || personalStatus === 'RESEARCHING' || personalStatus === 'SKIPPED') {
        return { ...base, status: personalStatus, scope: companyStatus === 'READY' ? 'user' : 'company', useCases: companyUseCases, profile: companyProfile }
    }
    if (companyStatus === 'READY') {
        return { ...base, status: 'READY', scope: personalStatus === 'FAILED' ? 'user' : 'company', useCases: companyUseCases, profile: companyProfile }
    }
    return { ...base, status: companyStatus, scope: 'company', useCases: companyUseCases, profile: companyProfile }
}

function emitProgress({ ctx, input, phase, message, done, result }: { ctx: ServerContext, input: AgentPersonalizationRef, phase: string, message: string, done: boolean, result: PersonalizationView | undefined }): void {
    ctx.agents.emitPersonalizationProgress({
        userId: input.userId,
        event: { platformId: input.platformId, scope: input.scope, phase, message, done, ...(result === undefined ? {} : { result }) },
    })
}

function parsedPrefill({ raw }: { raw: string | null }): z.infer<typeof Prefill> | null {
    if (raw === null) {
        return null
    }
    try {
        const parsed = Prefill.safeParse(JSON.parse(raw))
        return parsed.success ? parsed.data : null
    }
    catch {
        return null
    }
}

function nullableJson({ value }: { value: unknown }): string | null {
    return value === null || value === undefined ? null : db.json(value)
}

function nonEmpty({ value }: { value: string | undefined }): string | null {
    return value === undefined || value.trim().length === 0 ? null : value.trim()
}

function prefillKey({ platformId, userId }: { platformId: string, userId: string }): string {
    return `prefill:${platformId}:${userId}`
}

const PREFILL_TTL_SECONDS = 7 * 24 * 60 * 60
const FALLBACK_PLATFORM_NAME = 'My Platform'
const PERSONAL_PLATFORM_NAME_SUFFIX = /['’]s Platform$/

const UpsertRequest = z.object({
    website: z.string().trim().max(255).optional(),
    role: z.string().trim().max(120).optional(),
    personalize: z.boolean(),
})

const Prefill = z.object({
    role: z.string().nullable(),
    confidence: z.enum(['low', 'medium', 'high']).nullable(),
})

type PersonalizationView = {
    status: string
    personalStatus: string
    scope: 'company' | 'user'
    useCases: unknown[]
    profile: Record<string, unknown> | null
    companyInput: string | null
    roleInput: string | null
    prefill: z.infer<typeof Prefill> | null
}
