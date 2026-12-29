import { ApplicationEventActor, PluginRequest, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { pieceConnections } from './connections'
import { db } from './db'

export const agentAudit = {
    agentChanged({ ctx, action, row, actor }: { ctx: ServerContext, action: AgentAuditAction, row: Row, actor: AuditActor }): void {
        ctx.events.emitApplicationEvent({
            action,
            data: { agent: { id: db.str(row, 'id'), displayName: db.str(row, 'displayName') } },
            actor: eventActor({ actor, projectId: db.str(row, 'projectId') }),
        })
    },

    async pieceActionExecuted({ ctx, conversation, pieceName, actionName, connectionExternalId, result }: PieceActionExecuted): Promise<void> {
        try {
            const normalized = pieceConnections.normalizePieceName({ pieceName })
            const piece = await pieceConnections.pieceAuth({ ctx, platformId: db.str(conversation, 'platformId'), pieceName: normalized })
            const action = piece === null ? null : db.record(piece.actions[actionName])
            await emitExecuted({
                ctx,
                conversation,
                action: {
                    kind: 'PIECE',
                    pieceName: normalized,
                    pieceDisplayName: piece?.displayName ?? normalized,
                    actionName,
                    displayName: typeof action?.displayName === 'string' ? action.displayName : actionName,
                },
                failed: isFailure({ result }),
                connectionExternalId,
            })
        }
        catch (error) {
            ctx.log.warn('Could not record the agent action in the audit log', { error: error instanceof Error ? error.message : String(error) })
        }
    },

    async flowExecuted({ ctx, conversation, flowId, result }: { ctx: ServerContext, conversation: Row, flowId: string, result: unknown }): Promise<void> {
        try {
            const [flow] = await ctx.database.query({
                sql: 'SELECT COALESCE(pv."displayName", f."id") AS "displayName" FROM "flow" f LEFT JOIN "flow_version" pv ON pv."id" = f."publishedVersionId" WHERE f."id" = $1',
                params: [flowId],
            })
            await emitExecuted({ ctx, conversation, action: { kind: 'FLOW', flowId, displayName: flow === undefined ? flowId : db.str(flow, 'displayName') }, failed: isFailure({ result }), connectionExternalId: undefined })
        }
        catch (error) {
            ctx.log.warn('Could not record the agent flow run in the audit log', { error: error instanceof Error ? error.message : String(error) })
        }
    },
}

async function emitExecuted({ ctx, conversation, action, failed, connectionExternalId }: { ctx: ServerContext, conversation: Row, action: Record<string, string>, failed: boolean, connectionExternalId: string | undefined }): Promise<void> {
    const source = sourceOf({ row: conversation })
    const agentId = db.nullableStr(conversation, 'agentId')
    const [agent] = agentId === null ? [] : await ctx.database.query({ sql: 'SELECT "displayName" FROM "agent" WHERE "id" = $1', params: [agentId] })
    const flowRunId = db.nullableStr(conversation, 'flowRunId')
    const [run] = flowRunId === null ? [] : await ctx.database.query({ sql: 'SELECT "flowId" FROM "flow_run" WHERE "id" = $1', params: [flowRunId] })
    ctx.events.emitApplicationEvent({
        action: 'agent.action.executed',
        data: {
            source,
            conversation: { id: db.str(conversation, 'id'), source },
            ...(agentId === null ? {} : { agent: { id: agentId, ...(agent === undefined ? {} : { displayName: db.str(agent, 'displayName') }) } }),
            ...(flowRunId === null || run === undefined ? {} : { flow: { id: db.str(run, 'flowId'), runId: flowRunId } }),
            action,
            outcome: failed ? 'FAILED' : 'SUCCEEDED',
            ...(connectionExternalId === undefined ? {} : { connection: { externalId: connectionExternalId } }),
        },
        actor: { platformId: db.str(conversation, 'platformId'), userId: db.str(conversation, 'userId'), projectId: db.nullableStr(conversation, 'projectId') },
    })
}

function eventActor({ actor, projectId }: { actor: AuditActor, projectId: string }): ApplicationEventActor {
    if (!('request' in actor)) {
        return { platformId: actor.platformId, userId: actor.userId, projectId }
    }
    const principal = actor.request.principal
    if (principal === null) {
        return { request: actor.request }
    }
    return { platformId: principal.platformId, userId: principal.userId, projectId, request: actor.request }
}

function isFailure({ result }: { result: unknown }): boolean {
    if (!db.isRecord(result)) {
        return false
    }
    if (result.isError === true || result.success === false) {
        return true
    }
    const content = Array.isArray(result.content) ? result.content : []
    const first = content[0]
    return db.isRecord(first) && typeof first.text === 'string' && (first.text.startsWith('❌') || first.text.startsWith('⏳'))
}

function sourceOf({ row }: { row: Row }): string {
    const source = db.str(row, 'source')
    return source === 'AGENT' || source === 'AGENT_BUILDER' || source === 'FLOW_STEP' ? source : 'CHAT'
}

export type AgentAuditAction = 'agent.created' | 'agent.updated' | 'agent.published' | 'agent.unpublished' | 'agent.deleted'

export type AuditActor = { request: PluginRequest } | { platformId: string, userId: string }

type PieceActionExecuted = {
    ctx: ServerContext
    conversation: Row
    pieceName: string
    actionName: string
    connectionExternalId: string | undefined
    result: unknown
}
