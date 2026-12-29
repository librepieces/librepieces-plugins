import { AgentToolCallInput, AgentToolResult, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { agentWrites } from './agent-routes'
import { AgentConfig, agentDefaults, AgentTool } from './agent-schemas'
import { agentStore, AgentUser } from './agent-store'
import { agentAudit } from './audit'
import { conversations } from './conversations'
import { db } from './db'
import { gates } from './gates'

export const agentTools = {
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

async function run({ ctx, input, user, conversation }: ToolContext): Promise<AgentToolResult> {
    const projectId = db.nullableStr(conversation, 'projectId')
    switch (input.toolName) {
        case 'ap_execute_action': {
            const result = await executeAction({ ctx, input, user, conversation })
            const args = ExecuteActionInput.safeParse(input.toolInput)
            if (args.success) {
                const selected = await gates.selectedConnection({ cache: ctx.cache, conversationId: db.str(conversation, 'id'), pieceName: args.data.pieceName })
                await agentAudit.pieceActionExecuted({ ctx, conversation, pieceName: args.data.pieceName, actionName: args.data.actionName, connectionExternalId: args.data.connectionExternalId ?? selected?.externalId, result })
            }
            return result
        }
        case 'ap_list_agents':
            return listAgents({ ctx, user, projectId })
        case 'ap_create_agent': {
            const args = CreateAgentInput.parse(input.toolInput)
            if (projectId === null) {
                return failure({ message: 'Pick a project before creating an agent.' })
            }
            await agentStore.assertPermission({ ctx, user, projectId, permission: 'WRITE_AGENT' })
            const row = await agentWrites.insert({
                ctx,
                user,
                projectId,
                fields: { displayName: args.displayName, description: args.description ?? null, icon: agentDefaults.icon, color: agentDefaults.color, folderId: null, draft: { ...EMPTY_CONFIG, instructions: args.instructions } },
            })
            agentAudit.agentChanged({ ctx, action: 'agent.created', row, actor: user })
            return success({ message: `Created the agent "${args.displayName}".`, data: { agentId: db.str(row, 'id') } })
        }
        case 'ap_update_agent': {
            const args = UpdateAgentInput.parse(input.toolInput)
            const agent = await editableAgent({ ctx, user, conversation, agentId: args.agentId })
            const draft = draftOf({ row: agent })
            const updated = await agentWrites.update({
                ctx,
                id: db.str(agent, 'id'),
                platformId: user.platformId,
                changes: {
                    ...(args.displayName === undefined ? {} : { displayName: args.displayName }),
                    ...(args.description === undefined ? {} : { description: args.description }),
                    ...(args.instructions === undefined ? {} : { draft: { ...draft, instructions: args.instructions } }),
                    goLive: args.publish === true,
                },
            })
            auditUpdate({ ctx, row: updated, user, published: args.publish === true })
            return success({ message: `Updated the agent${args.publish === true ? ' and published it' : ''}.`, data: { agentId: db.str(agent, 'id') } })
        }
        case 'ap_add_agent_tool': {
            const args = AddToolInput.parse(input.toolInput)
            const agent = await editableAgent({ ctx, user, conversation, agentId: args.agentId })
            const draft = draftOf({ row: agent })
            const pieceVersion = await latestPieceVersion({ ctx, platformId: user.platformId, pieceName: args.pieceName })
            if (pieceVersion === null) {
                return failure({ message: `No piece named ${args.pieceName} is installed.` })
            }
            const taken = new Set(draft.tools.map((tool) => tool.toolName))
            const added: AgentTool[] = args.actionNames.flatMap((actionName) => {
                const toolName = uniqueName({ base: toolNameOf({ pieceName: args.pieceName, actionName }), taken })
                taken.add(toolName)
                return [{
                    type: 'PIECE' as const,
                    toolName,
                    pieceMetadata: {
                        pieceName: args.pieceName,
                        pieceVersion,
                        actionName,
                        ...(args.connectionExternalId === undefined ? {} : { predefinedInput: { auth: args.connectionExternalId, fields: {} } }),
                    },
                }]
            })
            const updated = await agentWrites.update({ ctx, id: db.str(agent, 'id'), platformId: user.platformId, changes: { draft: { ...draft, tools: [...draft.tools, ...added] }, goLive: args.publish === true } })
            auditUpdate({ ctx, row: updated, user, published: args.publish === true })
            return success({ message: `Added ${added.map((tool) => tool.toolName).join(', ')} to the agent.`, data: { agentId: db.str(agent, 'id') } })
        }
        case 'ap_remove_agent_tool': {
            const args = RemoveToolInput.parse(input.toolInput)
            const agent = await editableAgent({ ctx, user, conversation, agentId: args.agentId })
            const draft = draftOf({ row: agent })
            const kept = draft.tools.filter((tool) => !(tool.type === 'PIECE' && args.actionNames.includes(tool.pieceMetadata.actionName) && (args.pieceName === undefined || tool.pieceMetadata.pieceName === args.pieceName)) && !args.actionNames.includes(tool.toolName))
            const updated = await agentWrites.update({ ctx, id: db.str(agent, 'id'), platformId: user.platformId, changes: { draft: { ...draft, tools: kept }, goLive: args.publish === true } })
            auditUpdate({ ctx, row: updated, user, published: args.publish === true })
            return success({ message: `Removed ${draft.tools.length - kept.length} tool(s) from the agent.`, data: { agentId: db.str(agent, 'id') } })
        }
        default:
            return failure({ message: `${input.toolName} is not available on this server.` })
    }
}

async function executeAction({ ctx, input, conversation }: ToolContext): Promise<AgentToolResult> {
    const args = ExecuteActionInput.parse(input.toolInput)
    const projectId = args.projectId ?? db.nullableStr(conversation, 'projectId')
    if (projectId === null) {
        return failure({ message: 'Pick a project with ap_set_project_context before running an action.' })
    }
    const projects = await ctx.agents.userProjects({ platformId: input.platformId, userId: input.userId })
    if (!projects.some((project) => project.id === projectId)) {
        return failure({ message: 'The user cannot open that project.' })
    }
    const selected = await gates.selectedConnection({ cache: ctx.cache, conversationId: db.str(conversation, 'id'), pieceName: args.pieceName })
    const connectionExternalId = args.connectionExternalId ?? selected?.externalId
    return ctx.agents.runPieceAction({
        projectId,
        pieceName: args.pieceName,
        actionName: args.actionName,
        input: args.input ?? {},
        ...(connectionExternalId === undefined ? {} : { connectionExternalId }),
    })
}

async function listAgents({ ctx, user, projectId }: { ctx: ServerContext, user: AgentUser, projectId: string | null }): Promise<AgentToolResult> {
    if (projectId === null) {
        return failure({ message: 'Pick a project to list its agents.' })
    }
    const rows = await ctx.database.query({ sql: 'SELECT a.*, NULL AS "projectDisplayName", NULL AS "projectType" FROM "agent" a WHERE a."projectId" = $1 ORDER BY a."updated" DESC LIMIT 100', params: [projectId] })
    const visible = (await Promise.all(rows.map(async (row) => ({ row, ok: await agentStore.canSee({ ctx, user, row }) })))).filter((entry) => entry.ok).map((entry) => entry.row)
    const agents = visible.map((row) => {
        const config = draftOf({ row })
        return { id: db.str(row, 'id'), displayName: db.str(row, 'displayName'), description: db.nullableStr(row, 'description'), isPublished: row.published !== null && row.published !== undefined, tools: config.tools.map((tool) => tool.toolName) }
    })
    return success({ message: agents.length === 0 ? 'This project has no agents yet.' : agents.map((agent) => `- ${agent.displayName} (id ${agent.id})${agent.isPublished ? '' : ', not published'}`).join('\n'), data: { agents } })
}

async function editableAgent({ ctx, user, conversation, agentId }: { ctx: ServerContext, user: AgentUser, conversation: Row, agentId: string | undefined }): Promise<Row> {
    const id = agentId ?? db.nullableStr(conversation, 'agentId')
    if (id === null) {
        throw new Error('Say which agent to change: pass agentId (see ap_list_agents).')
    }
    const row = await agentStore.readable({ ctx, user, id })
    await agentStore.assertPermission({ ctx, user, projectId: db.str(row, 'projectId'), permission: 'WRITE_AGENT' })
    return row
}

async function latestPieceVersion({ ctx, platformId, pieceName }: { ctx: ServerContext, platformId: string, pieceName: string }): Promise<string | null> {
    const [row] = await ctx.database.query({
        sql: 'SELECT "version" FROM "piece_metadata" WHERE "name" = $1 AND ("platformId" IS NULL OR "platformId" = $2) ORDER BY "created" DESC LIMIT 1',
        params: [pieceName, platformId],
    })
    return row === undefined ? null : db.str(row, 'version')
}

function auditUpdate({ ctx, row, user, published }: { ctx: ServerContext, row: Row, user: AgentUser, published: boolean }): void {
    agentAudit.agentChanged({ ctx, action: 'agent.updated', row, actor: user })
    if (published) {
        agentAudit.agentChanged({ ctx, action: 'agent.published', row, actor: user })
    }
}

function draftOf({ row }: { row: Row }): AgentConfig {
    return agentStore.config({ row, key: 'draft' }) ?? EMPTY_CONFIG
}

function toolNameOf({ pieceName, actionName }: { pieceName: string, actionName: string }): string {
    const piece = pieceName.replace('@activepieces/piece-', '').replace(/[^a-zA-Z0-9]+/g, '_')
    return `${piece}_${actionName}`.replace(/[^a-zA-Z0-9_]+/g, '_').slice(0, 60)
}

function uniqueName({ base, taken }: { base: string, taken: Set<string> }): string {
    if (!taken.has(base)) {
        return base
    }
    const suffix = [...Array(MAX_NAME_ATTEMPTS).keys()].map((index) => `${base}_${index + 2}`).find((candidate) => !taken.has(candidate))
    return suffix ?? `${base}_${taken.size + 1}`
}

function success({ message, data }: { message: string, data: Record<string, unknown> }): AgentToolResult {
    return { content: [{ type: 'text', text: `✅ ${message}` }], structuredContent: data }
}

function failure({ message }: { message: string }): AgentToolResult {
    return { content: [{ type: 'text', text: `❌ ${message}` }], isError: true }
}

const MAX_NAME_ATTEMPTS = 50
const HANDLED = new Set(['ap_execute_action', 'ap_list_agents', 'ap_create_agent', 'ap_update_agent', 'ap_add_agent_tool', 'ap_remove_agent_tool'])
const EMPTY_CONFIG: AgentConfig = { instructions: '', provider: null, providerConfigId: null, modelName: null, modelTierId: null, maxSteps: agentDefaults.maxSteps, tools: [], structuredOutput: [] }

const ExecuteActionInput = z.object({
    projectId: z.string().optional(),
    pieceName: z.string().min(1),
    actionName: z.string().min(1),
    input: z.record(z.string(), z.unknown()).optional(),
    connectionExternalId: z.string().optional(),
})

const CreateAgentInput = z.object({
    displayName: z.string().min(1).max(200),
    instructions: z.string().max(51_200),
    description: z.string().max(2_000).optional(),
})

const UpdateAgentInput = z.object({
    agentId: z.string().optional(),
    displayName: z.string().min(1).max(200).optional(),
    description: z.string().max(2_000).optional(),
    instructions: z.string().max(51_200).optional(),
    publish: z.boolean().optional(),
})

const AddToolInput = z.object({
    agentId: z.string().optional(),
    pieceName: z.string().min(1),
    actionNames: z.array(z.string().min(1)).min(1).max(20),
    connectionExternalId: z.string().optional(),
    publish: z.boolean().optional(),
})

const RemoveToolInput = z.object({
    agentId: z.string().optional(),
    actionNames: z.array(z.string().min(1)).min(1),
    pieceName: z.string().optional(),
    publish: z.boolean().optional(),
})

type ToolContext = {
    ctx: ServerContext
    input: AgentToolCallInput
    user: AgentUser
    conversation: Row
}
