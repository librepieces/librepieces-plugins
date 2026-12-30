import { AgentRunJob, PluginRequest, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { agentJobs } from './agent-jobs'
import { AgentConfig, CreateAgentRequest, CreateAgentRunRequest, GetAgentQuery, ListAgentRunsQuery, ListAgentsQuery, ProjectQuery, UpdateAgentRequest } from './agent-schemas'
import { agentStore, AgentUser } from './agent-store'
import { agentAudit } from './audit'
import { conversations } from './conversations'
import { db } from './db'
import { http } from './http'

export const agentRoutes = {
    register({ ctx }: { ctx: ServerContext }): void {
        ctx.http.route({
            method: 'GET',
            path: '/agents',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const query = http.query({ schema: ListAgentsQuery, request })
                const limit = query.limit ?? DEFAULT_PAGE_SIZE
                const offset = decodeOffset({ cursor: query.cursor })
                const projectIds = await readableProjectIds({ ctx, user, projectId: query.projectId })
                if (query.projectId !== undefined && projectIds.length === 0) {
                    throw http.forbidden({ message: 'You cannot open that project' })
                }
                const connections = query.connectionExternalIds === undefined ? null : [query.connectionExternalIds].flat()
                const rows = projectIds.length === 0 ? [] : await ctx.database.query({
                    sql: `SELECT a.*, p."displayName" AS "projectDisplayName", p."type" AS "projectType"
                          FROM "agent" a JOIN "project" p ON p."id" = a."projectId"
                          WHERE a."projectId" = ANY($1::varchar[]) AND p."platformId" = $2
                            AND (a."visibility" <> 'RESTRICTED' OR a."ownerId" = $3 OR $3 = ANY(a."sharedWithUserIds") OR $4::boolean)
                            AND ($5::varchar IS NULL OR a."displayName" ILIKE '%' || $5 || '%')
                            AND ($6::text[] IS NULL OR EXISTS (
                                SELECT 1 FROM jsonb_array_elements(COALESCE(a."draft"->'tools', '[]'::jsonb)) t
                                WHERE t->'pieceMetadata'->'predefinedInput'->>'auth' = ANY($6::text[])
                            ))
                          ORDER BY ${ORDER_BY[query.sort ?? 'updated']}
                          LIMIT $7 OFFSET $8`,
                    params: [projectIds, user.platformId, user.userId, await isAdmin({ ctx, user }), query.search ?? null, connections === null ? null : connectionMatchers({ ids: connections }), limit + 1, offset],
                })
                const page = rows.slice(0, limit)
                return {
                    body: {
                        data: page.map((row) => agentStore.toSummary({ row })),
                        next: rows.length > limit ? encodeOffset({ offset: offset + limit }) : null,
                        previous: offset > 0 ? encodeOffset({ offset: Math.max(0, offset - limit) }) : null,
                    },
                }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/agents',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const body = http.body({ schema: CreateAgentRequest, request })
                await agentStore.assertPermission({ ctx, user, projectId: body.projectId, permission: 'WRITE_AGENT' })
                await assertSharesAreMembers({ ctx, platformId: user.platformId, projectId: body.projectId, userIds: body.sharedWithUserIds ?? [] })
                const row = await insertAgent({ ctx, user, projectId: body.projectId, fields: body })
                agentAudit.agentChanged({ ctx, action: 'agent.created', row, actor: { request } })
                return { status: 201, body: agentStore.toApi({ row }) }
            },
        })

        ctx.http.route({
            method: 'GET',
            path: '/agents/conversations/runs',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const query = http.query({ schema: ListAgentRunsQuery, request })
                const agent = await agentStore.readable({ ctx, user, id: query.agentId })
                if (db.str(agent, 'projectId') !== query.projectId) {
                    throw http.notFound({ entityType: 'agent', id: query.agentId })
                }
                const limit = query.limit ?? DEFAULT_PAGE_SIZE
                const cursor = query.cursor === undefined ? null : conversations.decodeCursor({ cursor: query.cursor })
                const rows = await ctx.database.query({
                    sql: `${RUN_SELECT}
                          WHERE c."projectId" = $1 AND c."agentId" = $2 AND c."source" = 'FLOW_STEP'
                            AND ($4::timestamptz IS NULL OR (c."created", c."id") < ($4::timestamptz, $5::varchar))
                          ORDER BY c."created" DESC, c."id" DESC
                          LIMIT $3`,
                    params: [query.projectId, query.agentId, limit + 1, cursor?.created ?? null, cursor?.id ?? ''],
                })
                const page = rows.slice(0, limit)
                const last = page[page.length - 1]
                return {
                    body: {
                        data: page.map((row) => toRunItem({ row, withMessages: false })),
                        next: rows.length > limit && last !== undefined ? conversations.encodeCursor({ created: db.iso(last.created), id: db.str(last, 'id') }) : null,
                        previous: null,
                    },
                }
            },
        })

        ctx.http.route({
            method: 'GET',
            path: '/agents/conversations/runs/:id',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const id = http.param({ request, name: 'id' })
                const query = http.query({ schema: ProjectQuery, request })
                const [row] = await ctx.database.query({
                    sql: `${RUN_SELECT} WHERE c."id" = $1 AND c."projectId" = $2 AND c."platformId" = $3 AND c."source" = 'FLOW_STEP'`,
                    params: [id, query.projectId, user.platformId],
                })
                const agentId = row === undefined ? null : db.nullableStr(row, 'agentId')
                if (row === undefined || agentId === null) {
                    throw http.notFound({ entityType: 'agent_run', id })
                }
                await agentStore.readable({ ctx, user, id: agentId })
                return { body: toRunItem({ row, withMessages: true }) }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/agents/runs',
            mount: 'api',
            access: 'engine',
            handler: async (request) => startFlowStepRun({ ctx, request }),
        })

        ctx.http.route({
            method: 'GET',
            path: '/agents/:id',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const query = http.query({ schema: GetAgentQuery, request })
                const row = await agentStore.readable({ ctx, user, id: http.param({ request, name: 'id' }) })
                const usage = query.includeUsage === 'true' ? { publishedFlowsUsingAgent: await agentStore.publishedFlowsUsing({ tx: ctx.database, projectId: db.str(row, 'projectId'), externalId: db.str(row, 'externalId') }) } : {}
                return { body: { ...agentStore.toApi({ row }), ...usage } }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/agents/:id',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const id = http.param({ request, name: 'id' })
                const body = http.body({ schema: UpdateAgentRequest, request })
                const current = await agentStore.readable({ ctx, user, id })
                await agentStore.assertPermission({ ctx, user, projectId: db.str(current, 'projectId'), permission: 'WRITE_AGENT' })
                if (changesSharing({ current, visibility: body.visibility, sharedWithUserIds: body.sharedWithUserIds })) {
                    await agentStore.assertCanManage({ ctx, user, row: current, action: 'change who can see' })
                }
                if (body.sharedWithUserIds !== undefined) {
                    const sharedBefore = db.strings(current, 'sharedWithUserIds')
                    await assertSharesAreMembers({ ctx, platformId: user.platformId, projectId: db.str(current, 'projectId'), userIds: body.sharedWithUserIds.filter((userId) => !sharedBefore.includes(userId)) })
                }
                const row = await updateAgent({ ctx, id, platformId: user.platformId, changes: body })
                agentAudit.agentChanged({ ctx, action: 'agent.updated', row, actor: { request } })
                if (body.goLive !== false) {
                    agentAudit.agentChanged({ ctx, action: 'agent.published', row, actor: { request } })
                }
                return { body: agentStore.toApi({ row }) }
            },
        })

        ctx.http.route({
            method: 'DELETE',
            path: '/agents/:id',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const id = http.param({ request, name: 'id' })
                const row = await agentStore.readable({ ctx, user, id })
                const projectId = db.str(row, 'projectId')
                await agentStore.assertPermission({ ctx, user, projectId, permission: 'WRITE_AGENT' })
                await agentStore.assertCanManage({ ctx, user, row, action: 'delete' })
                const usage = await agentStore.publishedFlowsUsing({ tx: ctx.database, projectId, externalId: db.str(row, 'externalId') })
                if (usage.total > 0) {
                    throw http.invalid({ message: `Published flows still use this agent: ${usage.names.join(', ')}` })
                }
                const conversationIds = await ctx.database.query({ sql: 'SELECT "id" FROM "agent_conversation" WHERE "agentId" = $1', params: [id] })
                await ctx.database.query({ sql: 'DELETE FROM "agent" WHERE "id" = $1 AND "projectId" = $2', params: [id, projectId] })
                await Promise.all(conversationIds.map(async (conversation) => ctx.agents.deleteConversationFiles({ platformId: user.platformId, conversationId: db.str(conversation, 'id') })))
                agentAudit.agentChanged({ ctx, action: 'agent.deleted', row, actor: { request } })
                return { status: 204 }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/agents/:id/unpublish',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const id = http.param({ request, name: 'id' })
                const current = await agentStore.readable({ ctx, user, id })
                const projectId = db.str(current, 'projectId')
                await agentStore.assertPermission({ ctx, user, projectId, permission: 'WRITE_AGENT' })
                if (current.published === null || current.published === undefined) {
                    return { body: agentStore.toApi({ row: current }) }
                }
                const usage = await agentStore.publishedFlowsUsing({ tx: ctx.database, projectId, externalId: db.str(current, 'externalId') })
                if (usage.total > 0) {
                    throw http.invalid({ message: `Published flows still use this agent: ${usage.names.join(', ')}` })
                }
                await ctx.database.query({ sql: 'UPDATE "agent" SET "published" = NULL, "updated" = now() WHERE "id" = $1 AND "projectId" = $2', params: [id, projectId] })
                const row = await agentStore.readable({ ctx, user, id })
                agentAudit.agentChanged({ ctx, action: 'agent.unpublished', row, actor: { request } })
                return { body: agentStore.toApi({ row }) }
            },
        })

        ctx.http.route({
            method: 'GET',
            path: '/agents/:id/move-preview',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const query = http.query({ schema: ProjectQuery, request })
                const row = await agentStore.readable({ ctx, user, id: http.param({ request, name: 'id' }) })
                if (db.str(row, 'projectId') !== query.projectId) {
                    await agentStore.assertPermission({ ctx, user, projectId: query.projectId, permission: 'READ_AGENT' })
                }
                return { body: await movePreview({ ctx, user, row, targetProjectId: query.projectId }) }
            },
        })

        ctx.http.route({
            method: 'POST',
            path: '/agents/:id/move',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const user = http.user(request)
                const id = http.param({ request, name: 'id' })
                const body = http.body({ schema: ProjectQuery, request })
                const row = await agentStore.readable({ ctx, user, id })
                const sourceProjectId = db.str(row, 'projectId')
                await agentStore.assertPermission({ ctx, user, projectId: sourceProjectId, permission: 'WRITE_AGENT' })
                await agentStore.assertCanManage({ ctx, user, row, action: 'move' })
                await agentStore.assertPermission({ ctx, user, projectId: body.projectId, permission: 'WRITE_AGENT' })
                await assertSamePlatform({ ctx, projectId: body.projectId, platformId: user.platformId })
                if (sourceProjectId === body.projectId) {
                    return { body: agentStore.toApi({ row }) }
                }
                const usage = await agentStore.publishedFlowsUsing({ tx: ctx.database, projectId: sourceProjectId, externalId: db.str(row, 'externalId') })
                if (usage.total > 0) {
                    throw http.invalid({ message: `Published flows still use this agent: ${usage.names.join(', ')}` })
                }
                const taken = await agentStore.findByExternalId({ tx: ctx.database, projectId: body.projectId, externalId: db.str(row, 'externalId') })
                const sharedWith = db.strings(row, 'sharedWithUserIds')
                const dropped = new Set(await agentStore.nonMembers({ ctx, platformId: user.platformId, projectId: body.projectId, userIds: sharedWith }))
                await ctx.database.query({
                    sql: 'UPDATE "agent" SET "projectId" = $2, "folderId" = NULL, "externalId" = $3, "sharedWithUserIds" = $4::varchar[], "updated" = now() WHERE "id" = $1 AND "projectId" = $5',
                    params: [id, body.projectId, taken === null ? db.str(row, 'externalId') : ctx.ids.newId(), sharedWith.filter((userId) => !dropped.has(userId)), sourceProjectId],
                })
                await ctx.database.query({ sql: 'UPDATE "agent_conversation" SET "projectId" = $2 WHERE "agentId" = $1 AND "source" <> \'FLOW_STEP\'', params: [id, body.projectId] })
                return { body: agentStore.toApi({ row: await agentStore.readable({ ctx, user, id }) }) }
            },
        })
    },
}

async function insertAgent({ ctx, user, projectId, fields }: { ctx: ServerContext, user: AgentUser, projectId: string, fields: AgentFields }): Promise<Row> {
    await assertSamePlatform({ ctx, projectId, platformId: user.platformId })
    const id = ctx.ids.newId()
    await ctx.database.query({
        sql: `INSERT INTO "agent" ("id", "created", "updated", "projectId", "ownerId", "externalId", "displayName", "description", "icon", "color", "visibility", "sharedWithUserIds", "draft", "published", "folderId")
              VALUES ($1, now(), now(), $2, $3, $4, $5, $6, $7, $8, $9, $10::varchar[], $11::jsonb, NULL, $12)`,
        params: [id, projectId, user.userId, ctx.ids.newId(), fields.displayName, fields.description, fields.icon, fields.color, fields.visibility ?? 'PROJECT', fields.sharedWithUserIds ?? [], db.json(fields.draft), fields.folderId],
    })
    const row = await agentStore.findOnPlatform({ tx: ctx.database, id, platformId: user.platformId, lock: false })
    if (row === null) {
        throw new Error('The agent was not created')
    }
    return row
}

async function updateAgent({ ctx, id, platformId, changes }: { ctx: ServerContext, id: string, platformId: string, changes: AgentChanges }): Promise<Row> {
    return ctx.database.transaction(async (tx) => {
        const current = await agentStore.findOnPlatform({ tx, id, platformId, lock: true })
        if (current === null) {
            throw http.notFound({ entityType: 'agent', id })
        }
        const draft = changes.draft ?? agentStore.config({ row: current, key: 'draft' })
        if (changes.goLive !== false && (draft === null || draft.instructions.trim().length === 0)) {
            throw http.invalid({ message: 'Write the agent\'s instructions before it goes live' })
        }
        await tx.query({
            sql: `UPDATE "agent" SET
                    "displayName" = COALESCE($2, "displayName"),
                    "description" = CASE WHEN $3::boolean THEN $4::varchar ELSE "description" END,
                    "icon" = COALESCE($5, "icon"),
                    "color" = COALESCE($6, "color"),
                    "visibility" = COALESCE($7, "visibility"),
                    "sharedWithUserIds" = COALESCE($8::varchar[], "sharedWithUserIds"),
                    "folderId" = CASE WHEN $9::boolean THEN $10::varchar ELSE "folderId" END,
                    "draft" = COALESCE($11::jsonb, "draft"),
                    "published" = CASE WHEN $12::boolean THEN COALESCE($11::jsonb, "draft") ELSE "published" END,
                    "updated" = now()
                  WHERE "id" = $1`,
            params: [
                id,
                changes.displayName ?? null,
                changes.description !== undefined, changes.description ?? null,
                changes.icon ?? null,
                changes.color ?? null,
                changes.visibility ?? null,
                changes.sharedWithUserIds ?? null,
                changes.folderId !== undefined, changes.folderId ?? null,
                changes.draft === undefined ? null : db.json(changes.draft),
                changes.goLive !== false,
            ],
        })
        const row = await agentStore.findOnPlatform({ tx, id, platformId, lock: false })
        if (row === null) {
            throw http.notFound({ entityType: 'agent', id })
        }
        return row
    })
}

async function startFlowStepRun({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<{ status: number, body: unknown }> {
    const principal = request.principal
    if (principal === null || principal.kind !== 'engine' || principal.projectId === null) {
        throw http.forbidden({ message: 'Only a flow run can start an agent step' })
    }
    const projectId = principal.projectId
    const body = http.body({ schema: CreateAgentRunRequest, request })
    const [flowRun] = await ctx.database.query({ sql: 'SELECT "flowId" FROM "flow_run" WHERE "id" = $1 AND "projectId" = $2', params: [body.flowRunId, projectId] })
    const [project] = await ctx.database.query({ sql: 'SELECT "ownerId", "platformId" FROM "project" WHERE "id" = $1', params: [projectId] })
    if (flowRun === undefined || project === undefined) {
        throw http.notFound({ entityType: 'flow_run', id: body.flowRunId })
    }
    const platformId = db.str(project, 'platformId')
    const userId = db.str(project, 'ownerId')
    const agent = body.agentId === undefined ? null : await agentStore.findByExternalId({ tx: ctx.database, projectId, externalId: body.agentId })
    if (body.agentId !== undefined && agent === null) {
        throw http.notFound({ entityType: 'agent', id: body.agentId })
    }
    const config: AgentConfig = agent === null
        ? { instructions: '', provider: body.provider ?? null, providerConfigId: body.providerConfigId ?? null, modelName: body.modelName ?? null, modelTierId: body.modelTierId ?? null, maxSteps: body.maxSteps ?? 20, tools: body.tools ?? [], structuredOutput: body.structuredOutput ?? [] }
        : agentStore.runnableConfig({ row: agent })
    const conversationId = ctx.ids.newId()
    const runId = ctx.ids.newId()
    await ctx.database.query({
        sql: `INSERT INTO "agent_conversation" ("id", "created", "updated", "platformId", "projectId", "userId", "title", "modelName", "modelTierId", "providerConfigId", "status", "messages", "uiMessages", "source", "agentId", "flowRunId", "waitpointId", "activeRunId")
              VALUES ($1, now(), now(), $2, $3, $4, $5, $6, $7, $8, 'STREAMING', '[]'::jsonb, '[]'::jsonb, 'FLOW_STEP', $9, $10, $11, $12)`,
        params: [conversationId, platformId, projectId, userId, agent === null ? 'Agent step' : db.str(agent, 'displayName'), config.modelName, config.modelTierId, config.providerConfigId, agent === null ? null : db.str(agent, 'id'), body.flowRunId, body.waitpointId, runId],
    })
    const job: AgentRunJob = {
        conversationId,
        runId,
        platformId,
        projectId,
        userId,
        userMessage: body.instruction,
        source: 'FLOW_STEP',
        ...agentJobs.modelFields({ config }),
        ...(agent === null ? {} : { agentId: db.str(agent, 'id') }),
        flowId: db.str(flowRun, 'flowId'),
        flowRunId: body.flowRunId,
        waitpointId: body.waitpointId,
        ...await agentJobs.toolFields({ ctx, projectId, tools: config.tools, structuredOutput: config.structuredOutput, maxSteps: config.maxSteps }),
    }
    try {
        await ctx.agents.enqueueRun({ job })
    }
    catch (error) {
        await ctx.database.query({ sql: 'UPDATE "agent_conversation" SET "status" = \'ERROR\', "updated" = now() WHERE "id" = $1', params: [conversationId] })
        throw error
    }
    return { status: 200, body: { conversationId, runId } }
}

async function movePreview({ ctx, user, row, targetProjectId }: { ctx: ServerContext, user: AgentUser, row: Row, targetProjectId: string }): Promise<Record<string, unknown>> {
    const config = agentStore.config({ row, key: 'draft' })
    const tools = config?.tools ?? []
    const moving = db.str(row, 'projectId') !== targetProjectId
    const sharedWith = db.strings(row, 'sharedWithUserIds')
    const losing = moving ? (await agentStore.nonMembers({ ctx, platformId: user.platformId, projectId: targetProjectId, userIds: sharedWith })).length : 0
    return {
        blockedByPublishedFlows: await agentStore.publishedFlowsUsing({ tx: ctx.database, projectId: db.str(row, 'projectId'), externalId: db.str(row, 'externalId') }),
        mayCreateAgentsThere: await agentStore.hasPermission({ ctx, user, projectId: targetProjectId, permission: 'WRITE_AGENT' }),
        toolsThatStopWorking: moving ? tools.flatMap((tool) => {
            if (tool.type === 'PIECE' && agentJobs.connectionOf({ auth: tool.pieceMetadata.predefinedInput?.auth }) !== undefined) {
                return [{ kind: 'connection', label: tool.pieceMetadata.pieceName.replace('@activepieces/piece-', '') }]
            }
            if (tool.type === 'FLOW') {
                return [{ kind: 'flow', label: tool.flowDisplayName ?? tool.toolName }]
            }
            if (tool.type === 'KNOWLEDGE_BASE') {
                return [{ kind: 'knowledge', label: tool.sourceName }]
            }
            return []
        }) : [],
        membersLosingAccess: losing,
    }
}

async function assertSharesAreMembers({ ctx, platformId, projectId, userIds }: { ctx: ServerContext, platformId: string, projectId: string, userIds: string[] }): Promise<void> {
    const outside = await agentStore.nonMembers({ ctx, platformId, projectId, userIds })
    if (outside.length > 0) {
        throw http.invalid({ message: `An agent can only be shared with members of its project. Not members: ${outside.join(', ')}` })
    }
}

function changesSharing({ current, visibility, sharedWithUserIds }: { current: Row, visibility: string | undefined, sharedWithUserIds: string[] | undefined }): boolean {
    if (visibility !== undefined && visibility !== db.str(current, 'visibility')) {
        return true
    }
    if (sharedWithUserIds === undefined) {
        return false
    }
    const before = new Set(db.strings(current, 'sharedWithUserIds'))
    const after = new Set(sharedWithUserIds)
    return before.size !== after.size || [...after].some((userId) => !before.has(userId))
}

async function readableProjectIds({ ctx, user, projectId }: { ctx: ServerContext, user: AgentUser, projectId: string | undefined }): Promise<string[]> {
    const projects = await ctx.agents.userProjects({ platformId: user.platformId, userId: user.userId })
    const candidates = projects.map((project) => project.id).filter((id) => projectId === undefined || id === projectId)
    const allowed = await Promise.all(candidates.map(async (id) => ({ id, ok: await agentStore.hasPermission({ ctx, user, projectId: id, permission: 'READ_AGENT' }) })))
    return allowed.filter((entry) => entry.ok).map((entry) => entry.id)
}

async function isAdmin({ ctx, user }: { ctx: ServerContext, user: AgentUser }): Promise<boolean> {
    const [row] = await ctx.database.query({ sql: 'SELECT "platformRole" FROM "user" WHERE "id" = $1 AND "platformId" = $2', params: [user.userId, user.platformId] })
    return row !== undefined && db.nullableStr(row, 'platformRole') === 'ADMIN'
}

async function assertSamePlatform({ ctx, projectId, platformId }: { ctx: ServerContext, projectId: string, platformId: string }): Promise<void> {
    const [row] = await ctx.database.query({ sql: 'SELECT 1 AS "found" FROM "project" WHERE "id" = $1 AND "platformId" = $2', params: [projectId, platformId] })
    if (row === undefined) {
        throw http.notFound({ entityType: 'project', id: projectId })
    }
}

function toRunItem({ row, withMessages }: { row: Row, withMessages: boolean }): Record<string, unknown> {
    const flowId = db.nullableStr(row, 'runFlowId')
    const flowRunId = db.nullableStr(row, 'flowRunId')
    return {
        ...conversations.toApi({ row, withMessages }),
        flow: flowId === null || flowRunId === null ? null : { flowRunId, flowId, displayName: db.nullableStr(row, 'flowDisplayName') ?? '' },
    }
}

function connectionMatchers({ ids }: { ids: string[] }): string[] {
    return ids.flatMap((id) => [id, `{{connections['${id}']}}`, `{{connections["${id}"]}}`])
}

function decodeOffset({ cursor }: { cursor: string | undefined }): number {
    if (cursor === undefined) {
        return 0
    }
    const value = Number(Buffer.from(cursor, 'base64url').toString('utf8'))
    return Number.isInteger(value) && value >= 0 ? value : 0
}

function encodeOffset({ offset }: { offset: number }): string {
    return Buffer.from(String(offset), 'utf8').toString('base64url')
}

export const agentWrites = { insert: insertAgent, update: updateAgent }

const DEFAULT_PAGE_SIZE = 20
const ORDER_BY = {
    updated: 'a."updated" DESC, a."id" DESC',
    created: 'a."created" DESC, a."id" DESC',
    name: 'a."displayName" ASC, a."id" ASC',
} as const
const RUN_SELECT = `SELECT c.*, fr."flowId" AS "runFlowId", fv."displayName" AS "flowDisplayName"
                    FROM "agent_conversation" c
                    LEFT JOIN "flow_run" fr ON fr."id" = c."flowRunId"
                    LEFT JOIN "flow_version" fv ON fv."id" = fr."flowVersionId"`

type AgentFields = {
    displayName: string
    description: string | null
    icon: string
    color: string
    visibility?: string
    sharedWithUserIds?: string[]
    folderId: string | null
    draft: AgentConfig
}

type AgentChanges = Partial<AgentFields> & { goLive?: boolean }
