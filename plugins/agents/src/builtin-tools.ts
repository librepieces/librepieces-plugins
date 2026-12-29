import { AgentCodeRunResult, AgentToolCallInput, Row, ServerContext, SqlQuery } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { AgentUser } from './agent-store'
import { pieceConnections } from './connections'
import { conversations } from './conversations'
import { db } from './db'
import { gates } from './gates'

export const builtinTools = {
    handles({ toolName }: { toolName: string }): boolean {
        return HANDLED.has(toolName)
    },

    async execute({ ctx, input }: { ctx: ServerContext, input: AgentToolCallInput }): Promise<{ result: unknown }> {
        const conversation = input.conversationId === undefined ? null : await conversations.findById({ tx: ctx.database, id: input.conversationId, lock: false })
        if (conversation === null || db.str(conversation, 'userId') !== input.userId || db.str(conversation, 'platformId') !== input.platformId) {
            return { result: failure({ message: 'This tool needs the conversation it runs in.' }) }
        }
        const user = { userId: input.userId, platformId: input.platformId }
        try {
            return { result: await run({ ctx, input, user, conversation }) }
        }
        catch (error) {
            return { result: failure({ message: error instanceof Error ? error.message : String(error) }) }
        }
    },
}

async function run({ ctx, input, user, conversation }: ToolContext): Promise<unknown> {
    switch (input.toolName) {
        case 'ap_run_code':
            return runCode({ ctx, input, user, conversation })
        case 'ap_discover_action_auth':
            return discoverActionAuth({ ctx, input, user, conversation })
        case 'ap_revalidate_connection':
            return revalidateConnection({ ctx, input, user, conversation })
        case 'ap_list_across_projects':
            return listAcrossProjects({ ctx, input, user, conversation })
        case 'ap_explore_data':
            return exploreData({ ctx, input, user, conversation })
        case '__action_requires_auth': {
            const args = PieceActionInput.parse(input.toolInput)
            const piece = await pieceConnections.pieceAuth({ ctx, platformId: user.platformId, pieceName: pieceConnections.normalizePieceName({ pieceName: args.pieceName }) })
            return piece === null ? null : pieceConnections.actionRequiresAuth({ piece, actionName: args.actionName }) ?? null
        }
        case '__get_available_connections': {
            const args = PieceInput.parse(input.toolInput)
            const choices = await pieceConnections.list({ ctx, user, pieceName: pieceConnections.normalizePieceName({ pieceName: args.pieceName }), preferredProjectId: db.nullableStr(conversation, 'projectId') })
            return choices.map((choice) => pieceConnections.toOption({ choice }))
        }
        case '__flow_write_check':
            return flowWriteCheck({ ctx, input, user, conversation })
        default:
            return failure({ message: `${input.toolName} is not available on this server.` })
    }
}

async function runCode({ ctx, input, user, conversation }: ToolContext): Promise<unknown> {
    const args = RunCodeInput.parse(input.toolInput)
    const projectId = await usableProject({ ctx, user, conversation })
    const conversationId = db.str(conversation, 'id')
    const files = await Promise.all((args.inputFileIds ?? []).map(async (fileId) => {
        const file = await ctx.agents.loadFile({ platformId: user.platformId, conversationId, fileId })
        return { name: file.fileName ?? fileId, mimeType: file.mimeType ?? 'application/octet-stream', data: file.data }
    }))
    const totalBytes = files.reduce((sum, file) => sum + file.data.length, 0)
    if (totalBytes > MAX_INPUT_FILE_BYTES) {
        return codeFailure({ message: `The attached files are too big to hand to code (${Math.round(totalBytes / 1_048_576)} MB, limit ${MAX_INPUT_FILE_BYTES / 1_048_576} MB).` })
    }
    const jsonValues = files.filter((file) => isJsonFile(file)).flatMap((file) => {
        const value = parseJson({ text: Buffer.from(file.data).toString('utf8') })
        return value === undefined ? [] : [value]
    })
    const inputs = {
        ...(args.input ?? {}),
        ...(files.length === 0 ? {} : { files: files.map((file) => ({ name: file.name, mimeType: file.mimeType, base64: Buffer.from(file.data).toString('base64') })) }),
        ...(jsonValues.length === 0 ? {} : { data: jsonValues.length === 1 ? jsonValues[0] : jsonValues }),
    }
    const outcome = await ctx.agents.runCode({ projectId, code: args.code, ...(args.packageJson === undefined ? {} : { packageJson: args.packageJson }), input: inputs })
    return codeResult({ ctx, user, projectId, conversationId, outcome })
}

async function codeResult({ ctx, user, projectId, conversationId, outcome }: { ctx: ServerContext, user: AgentUser, projectId: string, conversationId: string, outcome: AgentCodeRunResult }): Promise<unknown> {
    if (outcome.status !== 'succeeded') {
        const label = outcome.status === 'timeout' ? '⏳ The code did not finish' : '❌ The code failed'
        return { success: false, runId: outcome.runId ?? null, text: `${label}: ${outcome.errorMessage ?? 'no error message'}`, producedFiles: [] }
    }
    const returned = ReturnedFiles.safeParse(outcome.output)
    const fileList = returned.success ? returned.data.files.slice(0, MAX_OUTPUT_FILES) : []
    const producedFiles = await Promise.all(fileList.map(async (file) => {
        const data = Buffer.from(file.base64, 'base64')
        const saved = await ctx.agents.storeFile({ platformId: user.platformId, projectId, conversationId, data, mediaType: file.mimeType, fileName: file.name })
        return { fileId: saved.fileId, url: saved.url, mediaType: file.mimeType, fileName: file.name, byteSize: data.length }
    }))
    const rest = returned.success && db.isRecord(outcome.output) ? Object.fromEntries(Object.entries(outcome.output).filter(([key]) => key !== 'files')) : outcome.output
    const shown = producedFiles.length === 0 ? '' : `\nReturned ${producedFiles.length} file(s) to the user: ${producedFiles.map((file) => file.fileName).join(', ')}. They are already shown, do not paste them.`
    return { success: true, runId: outcome.runId ?? null, text: `✅ The code ran.\nResult:\n${bounded({ value: rest })}${shown}`, producedFiles }
}

async function discoverActionAuth({ ctx, input, user, conversation }: ToolContext): Promise<unknown> {
    const args = PieceInput.parse(input.toolInput)
    const pieceName = pieceConnections.normalizePieceName({ pieceName: args.pieceName })
    const piece = await pieceConnections.pieceAuth({ ctx, platformId: user.platformId, pieceName })
    if (piece === null) {
        return failure({ message: `No piece named ${pieceName} is installed. Search the pieces again for the exact name.` })
    }
    if (!piece.requiresAuth) {
        return { noAuthRequired: true, piece: pieceName, displayName: piece.displayName, content: [{ type: 'text', text: `${piece.displayName} needs no connection. Call its actions without auth.` }] }
    }
    const choices = await pieceConnections.list({ ctx, user, pieceName, preferredProjectId: db.nullableStr(conversation, 'projectId') })
    const connections = choices.map((choice) => pieceConnections.toOption({ choice }))
    if (connections.length === 0) {
        return { needsConnection: true, piece: pieceName, displayName: piece.displayName, authType: piece.authType, connections, content: [{ type: 'text', text: `${piece.displayName} needs a connection (${piece.authType ?? 'auth'}) and the user has none yet. Show ap_show_connection_required or the connection picker so they can add one.` }] }
    }
    const listed = connections.map((connection) => `- ${connection.label} (connectionExternalId ${connection.externalId}, project ${connection.project}, ${connection.status})`).join('\n')
    return { pickConnection: true, piece: pieceName, displayName: piece.displayName, authType: piece.authType, connections, content: [{ type: 'text', text: `${piece.displayName} needs a connection. Available:\n${listed}` }] }
}

async function revalidateConnection({ ctx, input, user, conversation }: ToolContext): Promise<unknown> {
    const args = RevalidateInput.parse(input.toolInput)
    const projects = await ctx.agents.userProjects({ platformId: user.platformId, userId: user.userId })
    const [row] = await ctx.database.query({
        sql: `SELECT "id", "displayName", "projectIds", "scope" FROM "app_connection"
              WHERE "platformId" = $1 AND "externalId" = $2 AND ("scope" = 'PLATFORM' OR "projectIds" && $3::varchar[])
              LIMIT 1`,
        params: [user.platformId, args.connectionExternalId, projects.map((project) => project.id)],
    })
    if (row === undefined) {
        return failure({ message: `No connection ${args.connectionExternalId} is visible to the user.` })
    }
    const linked = new Set(db.strings(row, 'projectIds'))
    const conversationProject = db.nullableStr(conversation, 'projectId')
    const projectId = conversationProject !== null && linked.has(conversationProject) ? conversationProject : projects.find((project) => linked.has(project.id))?.id ?? conversationProject ?? projects[0]?.id
    if (projectId === undefined) {
        return failure({ message: 'Pick a project before checking a connection.' })
    }
    await ctx.access.assertProjectPermission({
        principal: { kind: 'user', id: user.userId, userId: user.userId, platformId: user.platformId, projectId },
        projectId,
        permission: 'WRITE_APP_CONNECTION',
    })
    const { status } = await ctx.agents.revalidateConnection({ platformId: user.platformId, projectId, connectionId: db.str(row, 'id') })
    const working = status === 'ACTIVE'
    const label = db.str(row, 'displayName')
    return {
        connectionExternalId: args.connectionExternalId,
        status,
        working,
        content: [{ type: 'text', text: working ? `✅ The connection "${label}" works.` : `❌ The connection "${label}" does not work right now (${status}). Show the connection picker so the user can reconnect it, then retry.` }],
    }
}

async function listAcrossProjects({ ctx, input, user }: ToolContext): Promise<unknown> {
    const args = ListAcrossInput.parse(input.toolInput)
    const projects = await ctx.agents.userProjects({ platformId: user.platformId, userId: user.userId })
    const projectIds = projects.map((project) => project.id)
    const projectName = new Map(projects.map((project) => [project.id, project.displayName]))
    if (projectIds.length === 0) {
        return { content: [{ type: 'text', text: 'The user has no projects.' }] }
    }
    const status = args.status?.trim().toUpperCase() ?? null
    const rows = await ctx.database.query(listQuery({ resource: args.resource, projectIds, status, platformId: user.platformId }))
    const lines = rows.map((row) => `- [${projectName.get(db.str(row, 'projectId')) ?? db.str(row, 'projectId')}] ${db.str(row, 'name')} (id ${db.str(row, 'id')}${db.nullableStr(row, 'status') === null ? '' : `, ${db.str(row, 'status')}`})`)
    const header = rows.length === 0 ? `No ${args.resource} found across the user's ${projects.length} project(s).` : `${rows.length}${rows.length === MAX_LISTED ? '+' : ''} ${args.resource} across ${projects.length} project(s):`
    return { content: [{ type: 'text', text: [header, ...lines].join('\n') }] }
}

async function exploreData({ ctx, input, user, conversation }: ToolContext): Promise<unknown> {
    const args = ExploreInput.parse(input.toolInput)
    if (!isReadActionName({ actionName: args.actionName, input: args.input })) {
        return { success: false, error: `ap_explore_data only runs read-only actions (list/get/search/find/fetch/read/count/check). "${args.actionName}" looks like a write — use ap_execute_action for changes.` }
    }
    const projectId = await usableProject({ ctx, user, conversation })
    const selected = await gates.selectedConnection({ cache: ctx.cache, conversationId: db.str(conversation, 'id'), pieceName: pieceConnections.normalizePieceName({ pieceName: args.pieceName }) })
    const auth = args.input?.auth
    const connectionExternalId = typeof auth === 'string' && auth.length > 0 ? undefined : selected?.externalId
    return ctx.agents.runPieceAction({
        projectId,
        pieceName: args.pieceName,
        actionName: args.actionName,
        input: args.input ?? {},
        ...(connectionExternalId === undefined ? {} : { connectionExternalId }),
    })
}

async function flowWriteCheck({ ctx, input, user }: ToolContext): Promise<unknown> {
    const args = FlowInput.parse(input.toolInput)
    const projects = await ctx.agents.userProjects({ platformId: user.platformId, userId: user.userId })
    const [row] = await ctx.database.query({
        sql: `SELECT fv."trigger" FROM "flow" f JOIN "flow_version" fv ON fv."flowId" = f."id"
              WHERE f."id" = $1 AND f."projectId" = ANY($2::varchar[])
              ORDER BY fv."created" DESC LIMIT 1`,
        params: [args.flowId, projects.map((project) => project.id)],
    })
    if (row === undefined) {
        return { hasWrites: true, writeSteps: [] }
    }
    const writeSteps = stepsOf({ step: db.record(row.trigger) }).filter((step) => isWriteStep({ step })).map((step) => typeof step.displayName === 'string' ? step.displayName : String(step.name ?? 'step'))
    return { hasWrites: writeSteps.length > 0, writeSteps }
}

async function usableProject({ ctx, user, conversation }: { ctx: ServerContext, user: AgentUser, conversation: Row }): Promise<string> {
    const projectId = db.nullableStr(conversation, 'projectId')
    if (projectId === null) {
        throw new Error('Pick a project with ap_select_project first.')
    }
    const projects = await ctx.agents.userProjects({ platformId: user.platformId, userId: user.userId })
    if (!projects.some((project) => project.id === projectId)) {
        throw new Error('The user cannot open the project this chat is in.')
    }
    return projectId
}

function stepsOf({ step }: { step: Record<string, unknown> | null }): Record<string, unknown>[] {
    if (step === null) {
        return []
    }
    const nested = [step.nextAction, step.firstLoopAction, ...(Array.isArray(step.children) ? step.children : [])]
        .flatMap((child) => db.isRecord(child) ? stepsOf({ step: child }) : [])
    return [step, ...nested]
}

function isWriteStep({ step }: { step: Record<string, unknown> }): boolean {
    if (step.type === 'CODE') {
        return true
    }
    if (step.type !== 'PIECE') {
        return false
    }
    const settings = db.record(step.settings)
    const actionName = typeof settings?.actionName === 'string' ? settings.actionName : ''
    const stepInput = db.record(settings?.input) ?? undefined
    return !isReadActionName({ actionName, input: stepInput })
}

function isReadActionName({ actionName, input }: { actionName: string, input: Record<string, unknown> | undefined }): boolean {
    if (actionName === 'custom_api_call') {
        const method = typeof input?.method === 'string' ? input.method.toUpperCase() : undefined
        return method === undefined || READ_ONLY_HTTP_METHODS.includes(method)
    }
    const words = actionName.toLowerCase().split(/[_\-.]/)
    return READ_ACTION_WORDS.some((word) => words.includes(word)) && !WRITE_ACTION_WORDS.some((word) => words.includes(word))
}

function listQuery({ resource, projectIds, status, platformId }: { resource: ListedResource, projectIds: string[], status: string | null, platformId: string }): SqlQuery {
    switch (resource) {
        case 'flows':
            return {
                sql: `SELECT f."id", f."projectId", f."status", COALESCE(pv."displayName", lv."displayName", f."id") AS "name"
                      FROM "flow" f
                      LEFT JOIN "flow_version" pv ON pv."id" = f."publishedVersionId"
                      LEFT JOIN LATERAL (SELECT "displayName" FROM "flow_version" WHERE "flowId" = f."id" ORDER BY "created" DESC LIMIT 1) lv ON TRUE
                      WHERE f."projectId" = ANY($1::varchar[]) AND ($2::varchar IS NULL OR f."status" = $2)
                      ORDER BY f."updated" DESC LIMIT $3`,
                params: [projectIds, status, MAX_LISTED],
            }
        case 'tables':
            return {
                sql: 'SELECT t."id", t."projectId", NULL AS "status", t."name" FROM "table" t WHERE t."projectId" = ANY($1::varchar[]) ORDER BY t."updated" DESC LIMIT $2',
                params: [projectIds, MAX_LISTED],
            }
        case 'runs':
            return {
                sql: `SELECT r."id", r."projectId", r."status", COALESCE(fv."displayName", r."flowId") AS "name"
                      FROM "flow_run" r LEFT JOIN "flow_version" fv ON fv."id" = r."flowVersionId"
                      WHERE r."projectId" = ANY($1::varchar[]) AND ($2::varchar IS NULL OR r."status" = $2)
                      ORDER BY r."created" DESC LIMIT $3`,
                params: [projectIds, status, MAX_LISTED],
            }
        case 'connections':
            return {
                sql: `SELECT c."id", COALESCE(c."projectIds"[1], '') AS "projectId", c."status", c."displayName" || ' (' || c."pieceName" || ')' AS "name"
                      FROM "app_connection" c
                      WHERE c."platformId" = $1 AND c."projectIds" && $2::varchar[] AND ($3::varchar IS NULL OR c."status" = $3)
                      ORDER BY c."updated" DESC LIMIT $4`,
                params: [platformId, projectIds, status, MAX_LISTED],
            }
    }
}

function isJsonFile({ name, mimeType }: { name: string, mimeType: string }): boolean {
    return mimeType === 'application/json' || name.toLowerCase().endsWith('.json')
}

function parseJson({ text }: { text: string }): unknown {
    try {
        const value: unknown = JSON.parse(text)
        return value
    }
    catch {
        return undefined
    }
}

function bounded({ value }: { value: unknown }): string {
    const text = value === undefined ? '(no output)' : typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? String(value)
    return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n… (cut at ${MAX_RESULT_CHARS} characters)` : text
}

function codeFailure({ message }: { message: string }): unknown {
    return { success: false, text: `❌ ${message}`, producedFiles: [] }
}

function failure({ message }: { message: string }): { content: { type: 'text', text: string }[], isError: true } {
    return { content: [{ type: 'text', text: `❌ ${message}` }], isError: true }
}

const READ_ACTION_WORDS = ['list', 'get', 'search', 'find', 'fetch', 'read', 'count', 'check', 'verify', 'lookup']
const WRITE_ACTION_WORDS = ['delete', 'remove', 'send', 'post', 'publish', 'create', 'update', 'write', 'insert', 'reply', 'forward']
const READ_ONLY_HTTP_METHODS = ['GET', 'HEAD', 'OPTIONS']
const MAX_INPUT_FILE_BYTES = 10 * 1_048_576
const MAX_OUTPUT_FILES = 10
const MAX_RESULT_CHARS = 20_000
const MAX_LISTED = 100
const HANDLED = new Set(['ap_run_code', 'ap_discover_action_auth', 'ap_revalidate_connection', 'ap_list_across_projects', 'ap_explore_data', '__action_requires_auth', '__get_available_connections', '__flow_write_check'])

const PieceInput = z.object({ pieceName: z.string().min(1) })

const PieceActionInput = z.object({ pieceName: z.string().min(1), actionName: z.string().min(1) })

const FlowInput = z.object({ flowId: z.string().min(1) })

const RevalidateInput = z.object({ connectionExternalId: z.string().min(1) })

const ListAcrossInput = z.object({
    resource: z.enum(['flows', 'tables', 'runs', 'connections']),
    status: z.string().max(50).optional(),
})

const ExploreInput = z.object({
    pieceName: z.string().min(1),
    actionName: z.string().min(1),
    input: z.record(z.string(), z.unknown()).optional(),
})

const RunCodeInput = z.object({
    code: z.string().min(1).max(200_000),
    packageJson: z.string().max(20_000).optional(),
    inputFileIds: z.array(z.string().min(1)).max(20).optional(),
    input: z.record(z.string(), z.unknown()).optional(),
})

const ReturnedFiles = z.looseObject({
    files: z.array(z.object({ name: z.string().min(1).max(255), mimeType: z.string().min(1).max(255), base64: z.string() })),
})

type ListedResource = 'flows' | 'tables' | 'runs' | 'connections'

type ToolContext = {
    ctx: ServerContext
    input: AgentToolCallInput
    user: AgentUser
    conversation: Row
}
