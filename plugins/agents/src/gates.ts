import { PluginCache } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'

export const gates = {
    async open({ cache, gate }: { cache: PluginCache, gate: StoredGate }): Promise<void> {
        await cache.set({ key: gateKey({ gateId: gate.gateId }), value: JSON.stringify(gate), ttlSeconds: GATE_TTL_SECONDS })
        await cache.set({ key: pendingKey({ conversationId: gate.conversationId }), value: gate.gateId, ttlSeconds: GATE_TTL_SECONDS })
    },

    async read({ cache, gateId }: { cache: PluginCache, gateId: string }): Promise<StoredGate | null> {
        const raw = await cache.get({ key: gateKey({ gateId }) })
        if (raw === null) {
            return null
        }
        const parsed = StoredGateSchema.safeParse(safeJson({ raw }))
        return parsed.success ? parsed.data : null
    },

    async decide({ cache, gate, approved, payload }: { cache: PluginCache, gate: StoredGate, approved: boolean, payload: Record<string, unknown> | undefined }): Promise<void> {
        const decided: StoredGate = { ...gate, decision: { approved, ...(payload === undefined ? {} : { payload }) } }
        await cache.set({ key: gateKey({ gateId: gate.gateId }), value: JSON.stringify(decided), ttlSeconds: GATE_TTL_SECONDS })
        await clearPending({ cache, gate })
    },

    async pendingFor({ cache, conversationId }: { cache: PluginCache, conversationId: string }): Promise<StoredGate | null> {
        const gateId = await cache.get({ key: pendingKey({ conversationId }) })
        if (gateId === null) {
            return null
        }
        const gate = await gates.read({ cache, gateId })
        return gate === null || gate.decision !== undefined ? null : gate
    },

    async waitForDecision({ cache, gateId, timeoutMs }: { cache: PluginCache, gateId: string, timeoutMs: number }): Promise<GateDecision | 'pending'> {
        const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), MAX_BLOCK_MS)
        for (;;) {
            const gate = await gates.read({ cache, gateId })
            if (gate?.decision !== undefined) {
                await cache.delete({ key: gateKey({ gateId }) })
                return gate.decision
            }
            if (Date.now() + POLL_INTERVAL_MS > deadline) {
                return 'pending'
            }
            await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
        }
    },

    async rememberApproval({ cache, gate }: { cache: PluginCache, gate: StoredGate }): Promise<void> {
        await cache.set({ key: approvedKey({ gateId: gate.gateId }), value: JSON.stringify(gate), ttlSeconds: APPROVAL_TTL_SECONDS })
    },

    async consumeApproval({ cache, gateId }: { cache: PluginCache, gateId: string }): Promise<StoredGate | null> {
        const raw = await cache.get({ key: approvedKey({ gateId }) })
        if (raw === null) {
            return null
        }
        await cache.delete({ key: approvedKey({ gateId }) })
        const parsed = StoredGateSchema.safeParse(safeJson({ raw }))
        return parsed.success ? parsed.data : null
    },

    async rememberConnection({ cache, conversationId, pieceName, connection }: { cache: PluginCache, conversationId: string, pieceName: string, connection: SelectedConnection }): Promise<void> {
        await cache.set({ key: connectionKey({ conversationId, pieceName }), value: JSON.stringify(connection), ttlSeconds: CONNECTION_TTL_SECONDS })
    },

    async selectedConnection({ cache, conversationId, pieceName }: { cache: PluginCache, conversationId: string, pieceName: string }): Promise<SelectedConnection | null> {
        const raw = await cache.get({ key: connectionKey({ conversationId, pieceName }) })
        if (raw === null) {
            return null
        }
        const parsed = SelectedConnectionSchema.safeParse(safeJson({ raw }))
        return parsed.success ? parsed.data : null
    },
}

async function clearPending({ cache, gate }: { cache: PluginCache, gate: StoredGate }): Promise<void> {
    const pending = await cache.get({ key: pendingKey({ conversationId: gate.conversationId }) })
    if (pending === gate.gateId) {
        await cache.delete({ key: pendingKey({ conversationId: gate.conversationId }) })
    }
}

function safeJson({ raw }: { raw: string }): unknown {
    try {
        return JSON.parse(raw)
    }
    catch {
        return null
    }
}

function gateKey({ gateId }: { gateId: string }): string {
    return `gate:${gateId}`
}

function pendingKey({ conversationId }: { conversationId: string }): string {
    return `pending-gate:${conversationId}`
}

function approvedKey({ gateId }: { gateId: string }): string {
    return `approved-gate:${gateId}`
}

function connectionKey({ conversationId, pieceName }: { conversationId: string, pieceName: string }): string {
    return `connection:${conversationId}:${pieceName}`
}

const GATE_TTL_SECONDS = 60 * 60
const CONNECTION_TTL_SECONDS = 24 * 60 * 60
const APPROVAL_TTL_SECONDS = 10 * 60
const MAX_BLOCK_MS = 50_000
const POLL_INTERVAL_MS = 1_000

const GateDecisionSchema = z.object({
    approved: z.boolean(),
    payload: z.record(z.string(), z.unknown()).optional(),
})

const StoredGateSchema = z.object({
    gateId: z.string(),
    conversationId: z.string(),
    userId: z.string(),
    toolName: z.string(),
    displayName: z.string(),
    toolInput: z.record(z.string(), z.unknown()),
    taskTitle: z.string().optional(),
    adminChange: z.record(z.string(), z.unknown()).optional(),
    decision: GateDecisionSchema.optional(),
})

const SelectedConnectionSchema = z.object({
    externalId: z.string(),
    label: z.string(),
    projectId: z.string().nullable(),
})

export type StoredGate = z.infer<typeof StoredGateSchema>
export type GateDecision = z.infer<typeof GateDecisionSchema>
export type SelectedConnection = z.infer<typeof SelectedConnectionSchema>
