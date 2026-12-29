import { AgentHandlers, AgentMessageFile, AgentProject, AgentRunConfig, AgentRunConfigRequest, AgentRunSourceName, AgentSaveMessagesInput, Row, ServerContext, SqlExecutor } from '@librepieces/plugin-sdk/server'
import { agentStore } from './agent-store'
import { conversations } from './conversations'
import { db } from './db'
import { agentEmail } from './email'
import { http } from './http'
import { memory } from './memory'
import { prompt, PromptPageContext, PromptUser } from './prompt'
import { tools } from './tools'

export const workerHandlers = {
    create({ ctx }: { ctx: ServerContext }): AgentHandlers {
        return {
            getRunConfig: async (input) => runConfig({ ctx, input }),
            saveMessages: async (input) => saveMessages({ ctx, input }),
            updateProgress: async (input) => {
                await ctx.database.transaction(async (tx) => {
                    const row = await conversations.findById({ tx, id: input.conversationId, lock: true })
                    if (row === null || db.str(row, 'status') !== 'STREAMING' || !runIsActive({ row, runId: input.runId })) {
                        return
                    }
                    const storedMessages = db.list(row, 'messages')
                    const storedUi = db.list(row, 'uiMessages')
                    const messages = input.turn === undefined ? input.messages ?? storedMessages : [...storedMessages.slice(0, input.turn.baseMessageCount), ...input.turn.messages]
                    const uiMessages = input.turn === undefined ? input.uiMessages ?? storedUi : [...storedUi.slice(0, input.turn.baseUiMessageCount), ...input.turn.uiMessages]
                    await conversations.saveTranscript({ tx, id: input.conversationId, messages, uiMessages, status: null })
                })
            },
            heartbeat: async (input) => {
                await ctx.database.query({
                    sql: 'UPDATE "agent_conversation" SET "updated" = now() WHERE "id" = $1 AND "status" = \'STREAMING\' AND ($2::varchar IS NULL OR "activeRunId" = $2)',
                    params: [input.conversationId, input.runId ?? null],
                })
            },
            creditsLeft: async () => null,
            updateProjectContext: async (input) => {
                const row = await conversations.findById({ tx: ctx.database, id: input.conversationId, lock: false })
                if (row === null) {
                    throw http.notFound({ entityType: 'agent_conversation', id: input.conversationId })
                }
                if (input.projectId !== null) {
                    const projects = await ctx.agents.userProjects({ platformId: db.str(row, 'platformId'), userId: db.str(row, 'userId') })
                    if (!projects.some((project) => project.id === input.projectId)) {
                        throw http.forbidden({ message: 'The user cannot open that project' })
                    }
                }
                await ctx.database.query({
                    sql: 'UPDATE "agent_conversation" SET "projectId" = $2, "updated" = now() WHERE "id" = $1',
                    params: [input.conversationId, input.projectId],
                })
            },
            beginTask: async (input) => ctx.database.transaction(async (tx) => {
                const row = await ownedByPlatform({ tx, conversationId: input.conversationId, platformId: input.platformId })
                const claimId = ctx.ids.newId()
                if (input.taskId !== undefined) {
                    const [task] = await tx.query({
                        sql: 'UPDATE "agent_task" SET "claimId" = $3, "status" = \'RUNNING\', "updated" = now() WHERE "id" = $1 AND "conversationId" = $2 RETURNING "messages"',
                        params: [input.taskId, input.conversationId, claimId],
                    })
                    if (task !== undefined) {
                        return { taskId: input.taskId, claimId, messages: db.list(task, 'messages') }
                    }
                }
                const taskId = ctx.ids.newId()
                await tx.query({
                    sql: `INSERT INTO "agent_task" ("id", "created", "updated", "platformId", "projectId", "conversationId", "title", "status", "messages", "summary", "artifacts", "claimId")
                          VALUES ($1, now(), now(), $2, $3, $4, $5, 'RUNNING', '[]'::jsonb, NULL, '[]'::jsonb, $6)`,
                    params: [taskId, input.platformId, db.nullableStr(row, 'projectId'), input.conversationId, input.title.slice(0, MAX_TASK_TITLE_LENGTH), claimId],
                })
                return { taskId, claimId, messages: [] }
            }),
            finishTask: async (input) => {
                await ctx.database.query({
                    sql: 'UPDATE "agent_task" SET "status" = $5, "messages" = $6::jsonb, "summary" = $7, "artifacts" = $8::jsonb, "updated" = now() WHERE "id" = $1 AND "conversationId" = $2 AND "platformId" = $3 AND "claimId" = $4',
                    params: [input.taskId, input.conversationId, input.platformId, input.claimId, input.status, db.json(input.messages), input.summary, db.json(input.artifacts)],
                })
            },
            saveFile: async (input) => {
                const row = await ownedByPlatform({ tx: ctx.database, conversationId: input.conversationId, platformId: input.platformId })
                return ctx.agents.storeFile({
                    platformId: input.platformId,
                    projectId: input.projectId ?? db.nullableStr(row, 'projectId'),
                    conversationId: input.conversationId,
                    data: input.data,
                    mediaType: input.mediaType,
                    fileName: input.fileName ?? null,
                })
            },
            readFile: async (input) => {
                await ownedByPlatform({ tx: ctx.database, conversationId: input.conversationId, platformId: input.platformId })
                return ctx.agents.loadFile({ platformId: input.platformId, conversationId: input.conversationId, fileId: input.fileId })
            },
            executeTool: async (input) => tools.execute({ ctx, input }),
            sweepStaleConversations: async () => sweepStale({ ctx }),
            sweepRetention: async () => {
                await ctx.database.query({ sql: 'DELETE FROM "librepieces_agents_turn" WHERE "created" < now() - interval \'2 days\'' })
            },
        }
    },
}

async function runConfig({ ctx, input }: { ctx: ServerContext, input: AgentRunConfigRequest }): Promise<AgentRunConfig> {
    const runId = input.runId ?? null
    const known = runId === null ? null : await findTurn({ tx: ctx.database, runId })
    const userTurn = known === null ? await buildUserTurn({ ctx, input }) : null
    const transcript = await ctx.database.transaction(async (tx) => {
        const row = await conversations.findById({ tx, id: input.conversationId, lock: true })
        if (row === null || db.str(row, 'platformId') !== input.platformId || db.str(row, 'userId') !== input.userId) {
            throw http.notFound({ entityType: 'agent_conversation', id: input.conversationId })
        }
        if (runId !== null && db.nullableStr(row, 'activeRunId') !== runId) {
            throw http.superseded({ conversationId: input.conversationId })
        }
        const storedMessages = db.list(row, 'messages')
        const storedUi = db.list(row, 'uiMessages')
        const turn = runId === null ? null : await findTurn({ tx, runId })
        if (turn !== null || userTurn === null) {
            const base = turn ?? { baseMessageCount: storedMessages.length - 1, baseUiMessageCount: storedUi.length - 1 }
            return { row, allMessages: storedMessages.slice(0, base.baseMessageCount + 1), previousUiMessages: storedUi.slice(0, base.baseUiMessageCount + 1) }
        }
        const allMessages = [...storedMessages, userTurn.modelMessage]
        const previousUiMessages = [...storedUi, userTurn.uiMessage]
        await conversations.saveTranscript({ tx, id: input.conversationId, messages: allMessages, uiMessages: previousUiMessages, status: null })
        if (runId !== null) {
            await tx.query({
                sql: 'INSERT INTO "librepieces_agents_turn" ("runId", "conversationId", "baseMessageCount", "baseUiMessageCount") VALUES ($1, $2, $3, $4) ON CONFLICT ("runId") DO NOTHING',
                params: [runId, input.conversationId, storedMessages.length, storedUi.length],
            })
        }
        return { row, allMessages, previousUiMessages }
    })
    const source = sourceOf({ row: transcript.row })
    const projects = await ctx.agents.userProjects({ platformId: input.platformId, userId: input.userId })
    const storedProjectId = db.nullableStr(transcript.row, 'projectId')
    const pinned = source !== 'CHAT'
    const projectId = pinned || projects.some((project) => project.id === storedProjectId) ? storedProjectId : projects[0]?.id ?? null
    if (projectId !== storedProjectId) {
        await ctx.database.query({ sql: 'UPDATE "agent_conversation" SET "projectId" = $2 WHERE "id" = $1', params: [input.conversationId, projectId] })
    }
    const [user, platformName] = await Promise.all([
        userProfile({ ctx, platformId: input.platformId, userId: input.userId }),
        platformNameOf({ ctx, platformId: input.platformId }),
    ])
    const agentId = db.nullableStr(transcript.row, 'agentId')
    const agent = agentId === null ? null : await agentStore.findOnPlatform({ tx: ctx.database, id: agentId, platformId: input.platformId, lock: false })
    const systemPrompt = await systemPromptFor({ ctx, input, source, agent, platformName, user, projects, projectId })
    return {
        source,
        projectId,
        model: {
            modelTierId: input.modelTierId ?? null,
            provider: input.provider ?? null,
            providerConfigId: input.providerConfigId ?? null,
            modelName: input.modelName,
        },
        mcp: input.dryRun !== true && (source === 'CHAT' || source === 'AGENT_BUILDER'),
        ...(agentId === null ? {} : { agentId }),
        systemPrompt,
        messages: transcript.allMessages,
        allMessages: transcript.allMessages,
        previousUiMessages: transcript.previousUiMessages,
        projects: pinned ? projects.filter((project) => project.id === projectId) : projects,
        guides: {},
        emailEnabled: input.dryRun !== true && agentEmail.enabled({ ctx }),
        agentsAvailable: true,
        userEmail: user.email,
    }
}

async function systemPromptFor({ ctx, input, source, agent, platformName, user, projects, projectId }: SystemPromptParams): Promise<string> {
    const now = new Date()
    if (source === 'CHAT') {
        const remembered = await memory.read({ ctx, platformId: input.platformId, userId: input.userId })
        return prompt.system({ platformName, user, projects, projectId, memory: remembered, pageContext: pageContextOf({ input }), now })
    }
    const config = agent === null ? null : source === 'FLOW_STEP' ? agentStore.runnableConfig({ row: agent }) : agentStore.config({ row: agent, key: 'draft' })
    if (source === 'AGENT_BUILDER' && agent !== null) {
        return prompt.builder({ platformName, agentName: db.str(agent, 'displayName'), agentId: db.str(agent, 'id'), instructions: config?.instructions ?? '', now })
    }
    return prompt.agent({
        platformName,
        agentName: agent === null ? null : db.str(agent, 'displayName'),
        instructions: config?.instructions ?? '',
        unattended: source === 'FLOW_STEP',
        toolNames: (config?.tools ?? []).map((tool) => tool.toolName),
        now,
    })
}

function sourceOf({ row }: { row: Row }): AgentRunSourceName {
    const source = db.str(row, 'source')
    return source === 'AGENT' || source === 'AGENT_BUILDER' || source === 'FLOW_STEP' ? source : 'CHAT'
}

async function saveMessages({ ctx, input }: { ctx: ServerContext, input: AgentSaveMessagesInput }): Promise<void> {
    await ctx.database.transaction(async (tx) => {
        const row = await conversations.findById({ tx, id: input.conversationId, lock: true })
        if (row === null) {
            throw http.notFound({ entityType: 'agent_conversation', id: input.conversationId })
        }
        if (!runIsActive({ row, runId: input.runId })) {
            throw http.superseded({ conversationId: input.conversationId })
        }
        const storedMessages = db.list(row, 'messages')
        const storedUi = db.list(row, 'uiMessages')
        const messages = input.messages.length >= storedMessages.length ? input.messages : storedMessages
        const uiMessages = input.uiMessages.length >= storedUi.length ? input.uiMessages : storedUi
        const failure = input.failure
        const finalUi = failure === undefined ? uiMessages : withFailure({ uiMessages, failure })
        await conversations.saveTranscript({ tx, id: input.conversationId, messages, uiMessages: finalUi, status: failure === undefined ? 'IDLE' : 'ERROR' })
        await tx.query({
            sql: 'UPDATE "agent_conversation" SET "title" = COALESCE("title", $2), "modelName" = COALESCE("modelName", $3) WHERE "id" = $1',
            params: [input.conversationId, input.title?.slice(0, MAX_TITLE_LENGTH) ?? null, input.modelName ?? null],
        })
    })
}

function withFailure({ uiMessages, failure }: { uiMessages: unknown[], failure: { message: string, userMessage?: string } }): unknown[] {
    const last = uiMessages[uiMessages.length - 1]
    const userMessageMissing = failure.userMessage !== undefined && !(db.isRecord(last) && last.role === 'user')
    return [
        ...uiMessages,
        ...(userMessageMissing && failure.userMessage !== undefined ? [textMessage({ role: 'user', text: failure.userMessage })] : []),
        textMessage({ role: 'assistant', text: failure.message }),
    ]
}

function textMessage({ role, text }: { role: 'user' | 'assistant', text: string }): Record<string, unknown> {
    return { role, parts: [{ type: 'text', text }] }
}

function runIsActive({ row, runId }: { row: Row, runId: string | undefined }): boolean {
    return runId === undefined || db.nullableStr(row, 'activeRunId') === runId
}

async function ownedByPlatform({ tx, conversationId, platformId }: { tx: SqlExecutor, conversationId: string, platformId: string }): Promise<Row> {
    const row = await conversations.findById({ tx, id: conversationId, lock: false })
    if (row === null || db.str(row, 'platformId') !== platformId) {
        throw http.notFound({ entityType: 'agent_conversation', id: conversationId })
    }
    return row
}

async function findTurn({ tx, runId }: { tx: SqlExecutor, runId: string }): Promise<{ baseMessageCount: number, baseUiMessageCount: number } | null> {
    const [row] = await tx.query({ sql: 'SELECT "baseMessageCount", "baseUiMessageCount" FROM "librepieces_agents_turn" WHERE "runId" = $1', params: [runId] })
    if (row === undefined) {
        return null
    }
    return { baseMessageCount: db.nullableNum(row, 'baseMessageCount') ?? 0, baseUiMessageCount: db.nullableNum(row, 'baseUiMessageCount') ?? 0 }
}

async function buildUserTurn({ ctx, input }: { ctx: ServerContext, input: AgentRunConfigRequest }): Promise<{ modelMessage: Record<string, unknown>, uiMessage: Record<string, unknown> }> {
    const files = input.files ?? []
    const text = input.userMessage
    const textParts = text.length > 0 ? [{ type: 'text', text }] : []
    if (files.length === 0) {
        return { modelMessage: { role: 'user', content: text }, uiMessage: { role: 'user', parts: textParts } }
    }
    const timestamp = new Date().toISOString()
    const stored = await Promise.all(files.map(async (file, index) => {
        const data = Buffer.from(file.data, 'base64')
        const saved = await ctx.agents.storeFile({ platformId: input.platformId, projectId: input.projectId ?? null, conversationId: input.conversationId, data, mediaType: file.mimeType, fileName: file.name })
        return { type: 'file', toolCallId: `upload-${index}`, fileId: saved.fileId, url: saved.url, mediaType: file.mimeType, fileName: file.name, byteSize: data.length, timestamp }
    }))
    return {
        modelMessage: { role: 'user', content: [...textParts, ...files.map((file) => modelFilePart({ file }))] },
        uiMessage: { role: 'user', parts: [...textParts, ...stored] },
    }
}

function modelFilePart({ file }: { file: AgentMessageFile }): Record<string, unknown> {
    if (file.mimeType.startsWith('image/')) {
        return { type: 'image', image: file.data, mediaType: file.mimeType }
    }
    if (file.mimeType.startsWith('text/') || file.mimeType === 'application/json') {
        return { type: 'text', text: `Attached file ${file.name}:\n${Buffer.from(file.data, 'base64').toString('utf8')}` }
    }
    return { type: 'file', data: file.data, mediaType: file.mimeType, filename: file.name }
}

function pageContextOf({ input }: { input: AgentRunConfigRequest }): PromptPageContext | null {
    const context = input.pageContext ?? input.adminPageContext
    if (context === undefined || typeof context.kind !== 'string') {
        return null
    }
    return {
        kind: context.kind,
        ...optionalString({ key: 'id', value: context.id }),
        ...optionalString({ key: 'projectId', value: context.projectId }),
        ...optionalString({ key: 'label', value: context.label ?? context.doc }),
        ...optionalString({ key: 'stepName', value: context.stepName }),
    }
}

function optionalString({ key, value }: { key: string, value: unknown }): Record<string, string> {
    return typeof value === 'string' ? { [key]: value } : {}
}

async function userProfile({ ctx, platformId, userId }: { ctx: ServerContext, platformId: string, userId: string }): Promise<{ firstName: string, lastName: string, email: string }> {
    const [row] = await ctx.database.query({
        sql: 'SELECT ui."email", ui."firstName", ui."lastName" FROM "user" u JOIN "user_identity" ui ON ui."id" = u."identityId" WHERE u."id" = $1 AND u."platformId" = $2',
        params: [userId, platformId],
    })
    if (row === undefined) {
        throw http.notFound({ entityType: 'user', id: userId })
    }
    return { firstName: db.str(row, 'firstName'), lastName: db.str(row, 'lastName'), email: db.str(row, 'email') }
}

async function platformNameOf({ ctx, platformId }: { ctx: ServerContext, platformId: string }): Promise<string> {
    const [row] = await ctx.database.query({ sql: 'SELECT "name" FROM "platform" WHERE "id" = $1', params: [platformId] })
    return row === undefined ? 'this platform' : db.str(row, 'name')
}

async function sweepStale({ ctx }: { ctx: ServerContext }): Promise<void> {
    const stopped = await ctx.database.query({
        sql: `UPDATE "agent_conversation" SET "status" = 'ERROR', "uiMessages" = COALESCE("uiMessages", '[]'::jsonb) || $1::jsonb, "updated" = now()
              WHERE "status" = 'STREAMING' AND "updated" < now() - interval '5 minutes'
              RETURNING "id", "userId", "activeRunId"`,
        params: [db.json([textMessage({ role: 'assistant', text: STALE_MESSAGE })])],
    })
    for (const row of stopped) {
        const conversationId = db.str(row, 'id')
        const event = { userId: db.str(row, 'userId'), conversationId, runId: db.nullableStr(row, 'activeRunId') }
        ctx.agents.emitChatEvent({ ...event, event: { type: 'ERROR', data: { message: STALE_MESSAGE } } })
        ctx.agents.emitChatEvent({ ...event, event: { type: 'FINISHED', data: { conversationId } } })
    }
    if (stopped.length > 0) {
        ctx.log.info('Stopped chat runs that stopped reporting', { count: stopped.length })
    }
}

const MAX_TITLE_LENGTH = 200
const MAX_TASK_TITLE_LENGTH = 500
const STALE_MESSAGE = 'The response stopped unexpectedly. Send your message again to retry.'

type SystemPromptParams = {
    ctx: ServerContext
    input: AgentRunConfigRequest
    source: AgentRunSourceName
    agent: Row | null
    platformName: string
    user: PromptUser
    projects: AgentProject[]
    projectId: string | null
}
