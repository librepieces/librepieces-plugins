import { createHash, timingSafeEqual } from 'node:crypto'
import { PluginRequest, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { conversations } from './conversations'
import { db } from './db'
import { http } from './http'

export const agentEvals = {
    register({ ctx }: { ctx: ServerContext }): void {
        ctx.http.route({
            method: 'GET',
            path: '/agents/eval/sandbox-platform',
            mount: 'api',
            access: 'public',
            rateLimit: EVAL_RATE_LIMIT,
            handler: async (request) => {
                assertEvalKey({ ctx, request })
                const [row] = await ctx.database.query({ sql: 'SELECT "id" FROM "platform" ORDER BY "created" ASC LIMIT 1' })
                if (row === undefined) {
                    throw http.notFound({ entityType: 'platform', id: 'sandbox' })
                }
                return { body: { platformId: db.str(row, 'id') } }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/agents/eval/turn/start',
            mount: 'api',
            access: 'public',
            rateLimit: EVAL_RATE_LIMIT,
            handler: async (request) => {
                assertEvalKey({ ctx, request })
                const body = http.body({ schema: TurnStartRequest, request })
                const [platform] = await ctx.database.query({ sql: 'SELECT "ownerId" FROM "platform" WHERE "id" = $1', params: [body.platformId] })
                if (platform === undefined) {
                    throw http.notFound({ entityType: 'platform', id: body.platformId })
                }
                const userId = db.str(platform, 'ownerId')
                const runId = ctx.ids.newId()
                const conversation = await ctx.database.transaction(async (tx) => {
                    const existing = body.conversationId === undefined ? null : await conversations.findOwned({ tx, id: body.conversationId, platformId: body.platformId, userId, lock: true })
                    if (body.conversationId !== undefined && existing === null) {
                        throw http.notFound({ entityType: 'agent_conversation', id: body.conversationId })
                    }
                    if (existing !== null) {
                        await tx.query({ sql: 'UPDATE "agent_conversation" SET "status" = \'STREAMING\', "activeRunId" = $2, "updated" = now() WHERE "id" = $1', params: [db.str(existing, 'id'), runId] })
                        return existing
                    }
                    const [created] = await tx.query({
                        sql: `INSERT INTO "agent_conversation" ("id", "created", "updated", "platformId", "projectId", "userId", "title", "modelName", "status", "messages", "uiMessages", "source", "activeRunId")
                              VALUES ($1, now(), now(), $2, NULL, $3, $4, $5, 'STREAMING', '[]'::jsonb, '[]'::jsonb, 'CHAT', $6)
                              RETURNING *`,
                        params: [ctx.ids.newId(), body.platformId, userId, EVAL_TITLE, body.modelName ?? null, runId],
                    })
                    if (created === undefined) {
                        throw new Error('The eval conversation was not created')
                    }
                    return created
                })
                const conversationId = db.str(conversation, 'id')
                const live = body.executeTools === true
                const discoveryOnly = !live && body.discoveryOnly === true
                await ctx.agents.enqueueRun({
                    job: {
                        conversationId,
                        runId,
                        platformId: body.platformId,
                        projectId: db.nullableStr(conversation, 'projectId'),
                        userId,
                        userMessage: body.userMessage,
                        source: 'CHAT',
                        modelName: body.modelName ?? db.nullableStr(conversation, 'modelName'),
                        ...(live || discoveryOnly ? {} : { dryRun: true }),
                        ...(discoveryOnly ? { discoveryOnly: true } : {}),
                    },
                })
                const priorAssistantTurns = db.list(conversation, 'uiMessages').filter((message) => db.isRecord(message) && message.role === 'assistant').length
                return { body: { conversationId, runId, priorAssistantTurns } }
            },
        })

        ctx.http.route({
            method: 'GET',
            path: '/agents/eval/conversations/:id/state',
            mount: 'api',
            access: 'public',
            rateLimit: EVAL_RATE_LIMIT,
            handler: async (request) => {
                assertEvalKey({ ctx, request })
                const id = http.param({ request, name: 'id' })
                const row = await conversations.findById({ tx: ctx.database, id, lock: false })
                if (row === null || db.str(row, 'title') !== EVAL_TITLE) {
                    throw http.notFound({ entityType: 'agent_conversation', id })
                }
                return { body: { status: db.str(row, 'status'), uiMessages: db.list(row, 'uiMessages') } }
            },
        })
    },
}

function assertEvalKey({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): void {
    const expected = ctx.host.env({ name: 'AP_API_KEY' })
    const given = request.headers['api-key']
    if (expected === undefined || expected.length === 0 || given === undefined || !sameSecret({ a: given, b: expected })) {
        throw http.notFound({ entityType: 'route', id: 'agents/eval' })
    }
}

function sameSecret({ a, b }: { a: string, b: string }): boolean {
    return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
}

const EVAL_TITLE = 'Agent eval'
const EVAL_RATE_LIMIT = { max: 60, timeWindowMs: 60_000 }

const TurnStartRequest = z.object({
    platformId: z.string().min(1).max(64),
    userMessage: z.string().min(1).max(51_200),
    conversationId: z.string().min(1).max(64).optional(),
    executeTools: z.boolean().optional(),
    discoveryOnly: z.boolean().optional(),
    modelName: z.string().max(200).optional(),
})
