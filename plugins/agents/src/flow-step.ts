import { AgentHandlers, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { agentJobs } from './agent-jobs'
import { agentAudit } from './audit'
import { conversations } from './conversations'
import { db } from './db'
import { http } from './http'

export const flowStepHandlers = {
    create({ ctx }: { ctx: ServerContext }): AgentHandlers {
        return {
            resumeFlowStep: async (input) => {
                const row = await conversationOrThrow({ ctx, conversationId: input.conversationId })
                if (db.nullableStr(row, 'flowRunId') !== input.flowRunId || db.nullableStr(row, 'waitpointId') !== input.waitpointId) {
                    throw http.forbidden({ message: 'This run does not belong to that flow step' })
                }
                const projectId = projectOf({ row })
                await ctx.agents.resumeFlowStep({ projectId, flowRunId: input.flowRunId, waitpointId: input.waitpointId, output: input.output })
            },
            updateFlowStepProgress: async (input) => {
                const row = await conversationOrThrow({ ctx, conversationId: input.conversationId })
                if (db.nullableStr(row, 'flowRunId') !== input.flowRunId) {
                    throw http.forbidden({ message: 'This run does not belong to that flow run' })
                }
            },
            executePieceTool: async (input) => {
                const row = await conversationOrThrow({ ctx, conversationId: input.conversationId })
                const piece = http.parse({ schema: PieceMetadata, value: input.piece })
                const fields = piece.predefinedInput?.fields ?? {}
                const pinnedInput = Object.fromEntries(Object.entries(fields).flatMap(([name, field]) => field.mode === 'choose-yourself' ? [[name, field.value]] : field.mode === 'leave-empty' ? [[name, undefined]] : []))
                const connectionExternalId = agentJobs.connectionOf({ auth: piece.predefinedInput?.auth })
                const outcome = await ctx.agents.runPieceTool({
                    platformId: db.str(row, 'platformId'),
                    projectId: projectOf({ row }),
                    pieceName: piece.pieceName,
                    pieceVersion: piece.pieceVersion,
                    actionName: piece.actionName,
                    instruction: input.instruction,
                    pinnedInput,
                    ...(connectionExternalId === undefined ? {} : { connectionExternalId }),
                    model: { modelId: input.modelId, ...(input.providerConfigId === undefined ? {} : { providerConfigId: input.providerConfigId }) },
                })
                await agentAudit.pieceActionExecuted({ ctx, conversation: row, pieceName: piece.pieceName, actionName: piece.actionName, connectionExternalId, result: outcome.result })
                return { ...outcome, ...(connectionExternalId === undefined ? {} : { connectionLabel: connectionExternalId }) }
            },
            executeFlowTool: async (input) => {
                const row = await conversationOrThrow({ ctx, conversationId: input.conversationId })
                const result = await ctx.agents.runFlowTool({ projectId: projectOf({ row }), flowId: input.flowId, toolInput: input.toolInput })
                await agentAudit.flowExecuted({ ctx, conversation: row, flowId: input.flowId, result })
                return { result }
            },
            executeKnowledgeBaseTool: async (input) => {
                const row = await conversationOrThrow({ ctx, conversationId: input.conversationId })
                return { result: await ctx.agents.searchKnowledgeBase({ platformId: db.str(row, 'platformId'), projectId: projectOf({ row }), knowledgeBaseFileId: input.knowledgeBaseFileId, query: input.query }) }
            },
            assertAgentsResolve: async ({ projectId, agentExternalIds }) => {
                const rows = await ctx.database.query({
                    sql: 'SELECT "externalId" FROM "agent" WHERE "projectId" = $1 AND "externalId" = ANY($2::varchar[]) AND "published" IS NOT NULL',
                    params: [projectId, agentExternalIds],
                })
                const found = new Set(rows.map((row) => db.str(row, 'externalId')))
                const missing = [...new Set(agentExternalIds)].filter((id) => !found.has(id))
                if (missing.length > 0) {
                    throw http.invalid({ message: `This flow uses agents that are not live in this project: ${missing.join(', ')}. Publish them, or pick another agent.` })
                }
            },
        }
    },

    async sweepRetention({ ctx }: { ctx: ServerContext }): Promise<void> {
        const removed = await ctx.database.query({
            sql: `DELETE FROM "agent_conversation" WHERE "id" IN (
                      SELECT "id" FROM "agent_conversation" WHERE "source" = 'FLOW_STEP' AND "created" < now() - ($1::integer * interval '1 day') LIMIT 1000
                  ) RETURNING "id", "platformId"`,
            params: [FLOW_STEP_RETENTION_DAYS],
        })
        await Promise.all(removed.map(async (row) => ctx.agents.deleteConversationFiles({ platformId: db.str(row, 'platformId'), conversationId: db.str(row, 'id') })))
    },
}

async function conversationOrThrow({ ctx, conversationId }: { ctx: ServerContext, conversationId: string }): Promise<Row> {
    const row = await conversations.findById({ tx: ctx.database, id: conversationId, lock: false })
    if (row === null) {
        throw http.notFound({ entityType: 'agent_conversation', id: conversationId })
    }
    return row
}

function projectOf({ row }: { row: Row }): string {
    const projectId = db.nullableStr(row, 'projectId')
    if (projectId === null) {
        throw http.invalid({ message: 'Pick a project for this conversation before using its tools' })
    }
    return projectId
}

const FLOW_STEP_RETENTION_DAYS = 30

const PieceMetadata = z.object({
    pieceName: z.string().min(1),
    pieceVersion: z.string().min(1),
    actionName: z.string().min(1),
    predefinedInput: z.object({
        auth: z.string().optional(),
        fields: z.record(z.string(), z.object({ mode: z.string(), value: z.unknown() })),
    }).optional(),
})
