import { AgentRunJob, PluginRequest, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { agentJobs } from './agent-jobs'
import { agentStore } from './agent-store'
import { pieceConnections } from './connections'
import { conversations } from './conversations'
import { db } from './db'
import { chatFiles } from './files'
import { gates } from './gates'
import { ChatUser, http } from './http'
import { AdminPageContext, CreateConversationRequest, FeedbackRequest, ListConversationsQuery, PickerConnectionsQuery, ResourcePageContext, SendMessageRequest, ToolApprovalRequest, UpdateConversationRequest } from './schemas'

export const chatRoutes = {
    register({ ctx }: { ctx: ServerContext }): void {
        ctx.http.route({
            method: 'POST',
            path: '/agents/conversations',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const body = http.body({ schema: CreateConversationRequest, request })
                const agent = body.agentId === undefined ? null : await agentStore.readable({ ctx, user, id: body.agentId })
                const source = body.builder === true ? 'AGENT_BUILDER' : agent === null ? 'CHAT' : 'AGENT'
                const projectId = agent === null ? body.projectId ?? null : db.str(agent, 'projectId')
                if (agent === null && projectId !== null) {
                    await assertProjectAccess({ ctx, user, projectId })
                }
                if (body.builder === true && agent !== null) {
                    await agentStore.assertPermission({ ctx, user, projectId: db.str(agent, 'projectId'), permission: 'WRITE_AGENT' })
                }
                const config = agent === null ? null : agentStore.config({ row: agent, key: 'draft' })
                const [row] = await ctx.database.query({
                    sql: `INSERT INTO "agent_conversation" ("id", "created", "updated", "platformId", "projectId", "userId", "title", "modelName", "modelTierId", "providerConfigId", "status", "messages", "uiMessages", "source", "agentId")
                          VALUES ($1, now(), now(), $2, $3, $4, $5, $6, $7, $8, 'IDLE', '[]'::jsonb, '[]'::jsonb, $9, $10)
                          RETURNING *`,
                    params: [
                        ctx.ids.newId(), user.platformId, projectId, user.userId, body.title ?? null,
                        body.modelName ?? config?.modelName ?? null, body.modelTierId ?? config?.modelTierId ?? null, body.providerConfigId ?? config?.providerConfigId ?? null,
                        source, agent === null ? null : db.str(agent, 'id'),
                    ],
                })
                if (row === undefined) {
                    throw new Error('The conversation was not created')
                }
                return { status: 201, body: conversations.toApi({ row, withMessages: false }) }
            },
        })

        ctx.http.route({
            method: 'GET',
            path: '/agents/conversations',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const query = http.query({ schema: ListConversationsQuery, request })
                const limit = query.limit ?? DEFAULT_PAGE_SIZE
                const cursor = query.cursor === undefined ? null : conversations.decodeCursor({ cursor: query.cursor })
                const rows = await ctx.database.query({
                    sql: `SELECT * FROM "agent_conversation"
                          WHERE "platformId" = $1 AND "userId" = $2
                            AND (($6::varchar IS NULL AND "source" = 'CHAT' AND "agentId" IS NULL) OR ("agentId" = $6::varchar AND "source" <> 'FLOW_STEP'))
                            AND ($4::timestamptz IS NULL OR ("created", "id") < ($4::timestamptz, $5::varchar))
                          ORDER BY "created" DESC, "id" DESC
                          LIMIT $3`,
                    params: [user.platformId, user.userId, limit + 1, cursor?.created ?? null, cursor?.id ?? '', query.agentId ?? null],
                })
                const page = rows.slice(0, limit)
                const last = page[page.length - 1]
                return {
                    body: {
                        data: page.map((row) => conversations.toApi({ row, withMessages: false })),
                        next: rows.length > limit && last !== undefined ? conversations.encodeCursor({ created: db.iso(last.created), id: db.str(last, 'id') }) : null,
                        previous: null,
                    },
                }
            },
        })

        ctx.http.route({
            method: 'GET',
            path: '/agents/conversations/:id',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { row } = await owned({ ctx, request })
                return { body: conversations.toApi({ row, withMessages: false }) }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/agents/conversations/:id',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { user, id } = await owned({ ctx, request })
                const body = http.body({ schema: UpdateConversationRequest, request })
                const [row] = await ctx.database.query({
                    sql: `UPDATE "agent_conversation" SET
                            "title" = CASE WHEN $4::boolean THEN $5::varchar ELSE "title" END,
                            "modelName" = CASE WHEN $6::boolean THEN $7::varchar ELSE "modelName" END,
                            "modelTierId" = CASE WHEN $8::boolean THEN $9::varchar ELSE "modelTierId" END,
                            "providerConfigId" = CASE WHEN $10::boolean THEN $11::varchar ELSE "providerConfigId" END,
                            "updated" = now()
                          WHERE "id" = $1 AND "platformId" = $2 AND "userId" = $3
                          RETURNING *`,
                    params: [
                        id, user.platformId, user.userId,
                        body.title !== undefined, body.title ?? null,
                        body.modelName !== undefined, body.modelName ?? null,
                        body.modelTierId !== undefined, body.modelTierId ?? null,
                        body.providerConfigId !== undefined, body.providerConfigId ?? null,
                    ],
                })
                if (row === undefined) {
                    throw http.notFound({ entityType: 'agent_conversation', id })
                }
                return { body: conversations.toApi({ row, withMessages: false }) }
            },
        })

        ctx.http.route({
            method: 'DELETE',
            path: '/agents/conversations/:id',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { user, id, row } = await owned({ ctx, request })
                await ctx.database.query({ sql: 'DELETE FROM "agent_conversation" WHERE "id" = $1 AND "platformId" = $2 AND "userId" = $3', params: [id, user.platformId, user.userId] })
                await ctx.agents.deleteConversationFiles({ platformId: user.platformId, conversationId: id })
                const activeRunId = db.nullableStr(row, 'activeRunId')
                if (db.str(row, 'status') === 'STREAMING' && activeRunId !== null) {
                    await cancelQueued({ ctx, row, runId: activeRunId })
                }
                return { status: 204 }
            },
        })

        ctx.http.route({
            method: 'GET',
            path: '/agents/conversations/:id/messages',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { row, user } = await owned({ ctx, request })
                return { body: { data: await chatFiles.withFreshUrls({ ctx, platformId: user.platformId, uiMessages: db.list(row, 'uiMessages') }) } }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/agents/conversations/:id/messages',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const id = http.param({ request, name: 'id' })
                const body = http.body({ schema: SendMessageRequest, request })
                const runId = body.runId ?? ctx.ids.newId()
                const started = await ctx.database.transaction(async (tx) => {
                    const row = await conversations.findOwned({ tx, id, platformId: user.platformId, userId: user.userId, lock: true })
                    if (row === null) {
                        throw http.notFound({ entityType: 'agent_conversation', id })
                    }
                    await tx.query({ sql: 'UPDATE "agent_conversation" SET "status" = \'STREAMING\', "activeRunId" = $2, "updated" = now() WHERE "id" = $1', params: [id, runId] })
                    return { row, previousRunId: db.str(row, 'status') === 'STREAMING' ? db.nullableStr(row, 'activeRunId') : null }
                })
                const job: AgentRunJob = {
                    conversationId: id,
                    runId,
                    platformId: user.platformId,
                    projectId: db.nullableStr(started.row, 'projectId'),
                    userId: user.userId,
                    userMessage: body.content,
                    source: sourceOf({ row: started.row }),
                    modelName: db.nullableStr(started.row, 'modelName'),
                    ...optional({ key: 'modelTierId', value: db.nullableStr(started.row, 'modelTierId') }),
                    ...optional({ key: 'providerConfigId', value: db.nullableStr(started.row, 'providerConfigId') }),
                    ...(body.files === undefined || body.files.length === 0 ? {} : { files: body.files }),
                    ...(body.messageSource === undefined ? {} : { messageSource: body.messageSource }),
                    ...pageContextFields({ value: body.pageContext }),
                    ...await agentFields({ ctx, user, row: started.row }),
                }
                try {
                    await ctx.agents.enqueueRun({ job })
                }
                catch (error) {
                    await ctx.database.query({ sql: 'UPDATE "agent_conversation" SET "status" = \'IDLE\', "updated" = now() WHERE "id" = $1 AND "activeRunId" = $2', params: [id, runId] })
                    throw error
                }
                if (started.previousRunId !== null && started.previousRunId !== runId) {
                    await cancelQueued({ ctx, row: started.row, runId: started.previousRunId })
                }
                return { body: { conversationId: id, runId } }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/agents/conversations/:id/cancel',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { id, row, user } = await owned({ ctx, request })
                const activeRunId = db.nullableStr(row, 'activeRunId')
                if (db.str(row, 'status') !== 'STREAMING' || activeRunId === null) {
                    return { status: 200, body: null }
                }
                await ctx.database.query({ sql: 'UPDATE "agent_conversation" SET "status" = \'IDLE\', "updated" = now() WHERE "id" = $1 AND "activeRunId" = $2', params: [id, activeRunId] })
                const neverStarted = await cancelQueued({ ctx, row, runId: activeRunId })
                if (neverStarted) {
                    ctx.agents.emitChatEvent({ userId: user.userId, conversationId: id, runId: activeRunId, event: { type: 'FINISHED', data: { conversationId: id } } })
                }
                return { status: 200, body: null }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/agents/conversations/:id/messages/:messageIndex/feedback',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const id = http.param({ request, name: 'id' })
                const messageIndex = Number(http.param({ request, name: 'messageIndex' }))
                const body = http.body({ schema: FeedbackRequest, request })
                if (!Number.isInteger(messageIndex) || messageIndex < 0) {
                    throw http.invalid({ message: 'messageIndex must be a non-negative integer' })
                }
                await ctx.database.transaction(async (tx) => {
                    const row = await conversations.findOwned({ tx, id, platformId: user.platformId, userId: user.userId, lock: true })
                    if (row === null) {
                        throw http.notFound({ entityType: 'agent_conversation', id })
                    }
                    const uiMessages = db.list(row, 'uiMessages')
                    const message = uiMessages[messageIndex]
                    if (!db.isRecord(message) || message.role !== 'assistant') {
                        throw http.invalid({ message: 'Feedback goes on an assistant message' })
                    }
                    const rest = Object.fromEntries(Object.entries(message).filter(([key]) => key !== 'feedback'))
                    const updated = body.rating === null ? rest : { ...rest, feedback: { rating: body.rating, ...(body.reasons === undefined ? {} : { reasons: body.reasons }), ...(body.comment === undefined ? {} : { comment: body.comment }) } }
                    const next = uiMessages.map((entry, index) => index === messageIndex ? updated : entry)
                    await tx.query({ sql: 'UPDATE "agent_conversation" SET "uiMessages" = $2::jsonb WHERE "id" = $1', params: [id, db.json(next)] })
                })
                return { status: 200, body: null }
            },
        })

        ctx.http.route({
            method: 'GET',
            path: '/agents/conversations/:id/pending-gate',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { id } = await owned({ ctx, request })
                const gate = await gates.pendingFor({ cache: ctx.cache, conversationId: id })
                if (gate === null) {
                    return { body: null }
                }
                return {
                    body: {
                        gateId: gate.gateId,
                        toolName: gate.toolName,
                        displayName: gate.displayName,
                        toolInput: gate.toolInput,
                        ...(gate.taskTitle === undefined ? {} : { taskTitle: gate.taskTitle }),
                        ...(gate.adminChange === undefined ? {} : { adminChange: gate.adminChange }),
                    },
                }
            },
        })

        ctx.http.route({
            method: 'GET',
            path: '/agents/conversations/:id/connections',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { row, user } = await owned({ ctx, request })
                const query = http.query({ schema: PickerConnectionsQuery, request })
                const projectId = db.nullableStr(row, 'projectId')
                const choices = query.pieceName === undefined ? [] : await pieceConnections.list({ ctx, user, pieceName: pieceConnections.normalizePieceName({ pieceName: query.pieceName }), preferredProjectId: projectId })
                return { body: { connections: choices.map((choice) => pieceConnections.toOption({ choice })), reconnectOnly: false, ...optional({ key: 'projectId', value: projectId }) } }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/agents/tool-approvals/:gateId',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const gateId = http.param({ request, name: 'gateId' })
                const body = http.body({ schema: ToolApprovalRequest, request })
                const gate = await gates.read({ cache: ctx.cache, gateId })
                if (gate === null || gate.userId !== user.userId) {
                    throw http.notFound({ entityType: 'tool_approval', id: gateId })
                }
                await gates.decide({ cache: ctx.cache, gate, approved: body.approved, payload: body.payload })
                return { status: 200, body: null }
            },
        })
    },
}

async function owned({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<{ user: ChatUser, id: string, row: Row }> {
    const user = http.user(request)
    const id = http.param({ request, name: 'id' })
    const row = await conversations.findOwned({ tx: ctx.database, id, platformId: user.platformId, userId: user.userId, lock: false })
    if (row === null) {
        throw http.notFound({ entityType: 'agent_conversation', id })
    }
    return { user, id, row }
}

async function assertProjectAccess({ ctx, user, projectId }: { ctx: ServerContext, user: ChatUser, projectId: string }): Promise<void> {
    const projects = await ctx.agents.userProjects({ platformId: user.platformId, userId: user.userId })
    if (!projects.some((project) => project.id === projectId)) {
        throw http.forbidden({ message: 'You cannot open that project' })
    }
}

function sourceOf({ row }: { row: Row }): AgentRunJob['source'] {
    const source = db.str(row, 'source')
    return source === 'AGENT' || source === 'AGENT_BUILDER' ? source : 'CHAT'
}

async function agentFields({ ctx, user, row }: { ctx: ServerContext, user: ChatUser, row: Row }): Promise<Partial<AgentRunJob>> {
    const agentId = db.nullableStr(row, 'agentId')
    if (agentId === null) {
        return {}
    }
    const agent = await agentStore.readable({ ctx, user, id: agentId })
    if (db.str(row, 'source') !== 'AGENT') {
        return { agentId }
    }
    const config = agentStore.config({ row: agent, key: 'draft' })
    if (config === null) {
        return { agentId }
    }
    return { agentId, ...await agentJobs.toolFields({ ctx, projectId: db.str(agent, 'projectId'), tools: config.tools, structuredOutput: config.structuredOutput, maxSteps: config.maxSteps }) }
}

async function cancelQueued({ ctx, row, runId }: { ctx: ServerContext, row: Row, runId: string }): Promise<boolean> {
    try {
        return await ctx.agents.cancelQueuedRun({ runId, platformId: db.str(row, 'platformId'), projectId: db.nullableStr(row, 'projectId') })
    }
    catch (error) {
        ctx.log.warn('Could not remove a queued chat run', { runId, error: error instanceof Error ? error.message : String(error) })
        return false
    }
}

function pageContextFields({ value }: { value: unknown }): Pick<AgentRunJob, 'pageContext' | 'adminPageContext'> {
    const admin = AdminPageContext.safeParse(value)
    if (admin.success) {
        return { adminPageContext: admin.data }
    }
    const resource = ResourcePageContext.safeParse(value)
    return resource.success ? { pageContext: resource.data } : {}
}

function optional<K extends string>({ key, value }: { key: K, value: string | null }): Partial<Record<K, string>> {
    if (value === null) {
        return {}
    }
    const entry: Partial<Record<K, string>> = {}
    entry[key] = value
    return entry
}

const DEFAULT_PAGE_SIZE = 20
