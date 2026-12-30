import { AgentToolCallInput, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { agentTools } from './agent-tools'
import { builtinTools } from './builtin-tools'
import { conversations } from './conversations'
import { db } from './db'
import { gates } from './gates'
import { memory } from './memory'

export const tools = {
    async execute({ ctx, input }: { ctx: ServerContext, input: AgentToolCallInput }): Promise<{ result: unknown, cancelReason?: string }> {
        switch (input.toolName) {
            case '__cancel_check':
                return cancelCheck({ ctx, input })
            case '__store_pending_gate':
                return storePendingGate({ ctx, input })
            case '__approval_wait':
                return approvalWait({ ctx, input })
            case '__store_selected_connection':
                return storeSelectedConnection({ ctx, input })
            case '__get_selected_connection':
                return getSelectedConnection({ ctx, input })
            case '__action_read_only':
            case '__describe_platform_write':
                return { result: null }
            case 'ap_remember':
                return remember({ ctx, input })
            default:
                if (agentTools.handles({ toolName: input.toolName })) {
                    return agentTools.execute({ ctx, input })
                }
                if (builtinTools.handles({ toolName: input.toolName })) {
                    return builtinTools.execute({ ctx, input })
                }
                return { result: { success: false, error: `❌ ${input.toolName} is not available on this server. Tell the user it cannot be done from the chat here.` } }
        }
    },
}

async function cancelCheck({ ctx, input }: { ctx: ServerContext, input: AgentToolCallInput }): Promise<{ result: boolean, cancelReason?: string }> {
    const parsed = CancelCheckInput.safeParse(input.toolInput)
    const conversationId = parsed.success ? parsed.data.conversationId : input.conversationId
    if (conversationId === undefined) {
        return { result: false }
    }
    const row = await conversations.findById({ tx: ctx.database, id: conversationId, lock: false })
    if (row === null) {
        return { result: true, cancelReason: 'conversation_deleted' }
    }
    const runId = parsed.success ? parsed.data.runId : input.runId
    const activeRunId = db.nullableStr(row, 'activeRunId')
    if (runId !== undefined && activeRunId !== null && activeRunId !== runId) {
        return { result: true, cancelReason: 'preempted' }
    }
    if (db.str(row, 'status') !== 'STREAMING') {
        return { result: true, cancelReason: 'user_cancel' }
    }
    return { result: false }
}

async function storePendingGate({ ctx, input }: { ctx: ServerContext, input: AgentToolCallInput }): Promise<{ result: unknown }> {
    const parsed = PendingGateInput.safeParse(input.toolInput)
    if (!parsed.success) {
        return { result: { stored: false } }
    }
    const gate = parsed.data
    const row = await conversations.findById({ tx: ctx.database, id: gate.conversationId, lock: false })
    if (row === null || db.str(row, 'userId') !== input.userId || db.str(row, 'platformId') !== input.platformId) {
        return { result: { stored: false } }
    }
    await gates.open({
        cache: ctx.cache,
        gate: {
            gateId: gate.gateId,
            conversationId: gate.conversationId,
            userId: input.userId,
            toolName: gate.toolName,
            displayName: gate.displayName,
            toolInput: gate.toolInput,
            ...(gate.taskTitle === undefined ? {} : { taskTitle: gate.taskTitle }),
            ...(gate.adminChange === undefined ? {} : { adminChange: gate.adminChange }),
        },
    })
    return { result: { stored: true } }
}

async function approvalWait({ ctx, input }: { ctx: ServerContext, input: AgentToolCallInput }): Promise<{ result: unknown }> {
    const parsed = ApprovalWaitInput.safeParse(input.toolInput)
    if (!parsed.success) {
        return { result: 'pending' }
    }
    const gate = await gates.read({ cache: ctx.cache, gateId: parsed.data.gateId })
    if (gate !== null && gate.userId !== input.userId) {
        return { result: 'pending' }
    }
    const decision = await gates.waitForDecision({ cache: ctx.cache, gateId: parsed.data.gateId, timeoutMs: parsed.data.timeoutMs ?? DEFAULT_WAIT_MS })
    if (decision !== 'pending' && decision.approved && gate !== null) {
        await gates.rememberApproval({ cache: ctx.cache, gate })
    }
    return { result: decision }
}

async function storeSelectedConnection({ ctx, input }: { ctx: ServerContext, input: AgentToolCallInput }): Promise<{ result: unknown }> {
    const parsed = SelectedConnectionInput.safeParse(input.toolInput)
    if (!parsed.success || input.conversationId === undefined) {
        return { result: { stored: false } }
    }
    await gates.rememberConnection({
        cache: ctx.cache,
        conversationId: input.conversationId,
        pieceName: parsed.data.pieceName,
        connection: { externalId: parsed.data.connectionExternalId, label: parsed.data.label ?? parsed.data.connectionExternalId, projectId: parsed.data.projectId ?? null },
    })
    return { result: { stored: true } }
}

async function getSelectedConnection({ ctx, input }: { ctx: ServerContext, input: AgentToolCallInput }): Promise<{ result: unknown }> {
    const parsed = PieceNameInput.safeParse(input.toolInput)
    if (!parsed.success || input.conversationId === undefined) {
        return { result: null }
    }
    return { result: await gates.selectedConnection({ cache: ctx.cache, conversationId: input.conversationId, pieceName: parsed.data.pieceName }) }
}

async function remember({ ctx, input }: { ctx: ServerContext, input: AgentToolCallInput }): Promise<{ result: unknown }> {
    const parsed = RememberInput.safeParse(input.toolInput)
    if (!parsed.success) {
        return { result: { saved: false, message: 'Nothing to remember: pass one short statement in "memory".' } }
    }
    await memory.append({ ctx, platformId: input.platformId, userId: input.userId, entries: [parsed.data.memory] })
    return { result: { saved: true, message: 'Saved to the user\'s memory.' } }
}

const DEFAULT_WAIT_MS = 50_000

const CancelCheckInput = z.object({
    conversationId: z.string(),
    runId: z.string().optional(),
})

const PendingGateInput = z.object({
    conversationId: z.string(),
    gateId: z.string().min(1).max(200),
    toolName: z.string(),
    displayName: z.string(),
    toolInput: z.record(z.string(), z.unknown()),
    taskTitle: z.string().optional(),
    adminChange: z.record(z.string(), z.unknown()).optional(),
})

const ApprovalWaitInput = z.object({
    gateId: z.string().min(1).max(200),
    timeoutMs: z.number().int().nonnegative().optional(),
})

const SelectedConnectionInput = z.object({
    pieceName: z.string().min(1),
    connectionExternalId: z.string().min(1),
    label: z.string().optional(),
    projectId: z.string().nullable().optional(),
})

const PieceNameInput = z.object({
    pieceName: z.string().min(1),
})

const RememberInput = z.object({
    memory: z.string().trim().min(1).max(1_000),
})
