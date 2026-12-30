import { Row, SqlExecutor } from '@librepieces/plugin-sdk/server'
import { db } from './db'

export const conversations = {
    toApi({ row, withMessages }: { row: Row, withMessages: boolean }): ConversationView {
        return {
            id: db.str(row, 'id'),
            created: db.iso(row.created),
            updated: db.iso(row.updated),
            platformId: db.str(row, 'platformId'),
            projectId: db.nullableStr(row, 'projectId'),
            userId: db.str(row, 'userId'),
            agentId: db.nullableStr(row, 'agentId'),
            flowRunId: db.nullableStr(row, 'flowRunId'),
            waitpointId: db.nullableStr(row, 'waitpointId'),
            aiCredits: db.nullableNum(row, 'aiCredits'),
            source: db.str(row, 'source'),
            title: db.nullableStr(row, 'title'),
            modelName: db.nullableStr(row, 'modelName'),
            modelTierId: db.nullableStr(row, 'modelTierId'),
            providerConfigId: db.nullableStr(row, 'providerConfigId'),
            status: db.str(row, 'status'),
            activeRunId: db.nullableStr(row, 'activeRunId'),
            messages: withMessages ? db.list(row, 'messages') : [],
            uiMessages: withMessages ? db.nullableList(row, 'uiMessages') : null,
            summary: db.nullableStr(row, 'summary'),
            summarizedUpToIndex: db.nullableNum(row, 'summarizedUpToIndex'),
        }
    },

    async findOwned({ tx, id, platformId, userId, lock }: { tx: SqlExecutor, id: string, platformId: string, userId: string, lock: boolean }): Promise<Row | null> {
        const [row] = await tx.query({
            sql: `SELECT * FROM "agent_conversation" WHERE "id" = $1 AND "platformId" = $2 AND "userId" = $3${lock ? ' FOR UPDATE' : ''}`,
            params: [id, platformId, userId],
        })
        return row ?? null
    },

    async findById({ tx, id, lock }: { tx: SqlExecutor, id: string, lock: boolean }): Promise<Row | null> {
        const [row] = await tx.query({
            sql: `SELECT * FROM "agent_conversation" WHERE "id" = $1${lock ? ' FOR UPDATE' : ''}`,
            params: [id],
        })
        return row ?? null
    },

    async saveTranscript({ tx, id, messages, uiMessages, status }: { tx: SqlExecutor, id: string, messages: unknown[], uiMessages: unknown[], status: ConversationStatus | null }): Promise<void> {
        await tx.query({
            sql: 'UPDATE "agent_conversation" SET "messages" = $2::jsonb, "uiMessages" = $3::jsonb, "status" = COALESCE($4, "status"), "updated" = now() WHERE "id" = $1',
            params: [id, db.json(messages), db.json(uiMessages), status],
        })
    },

    encodeCursor({ created, id }: { created: string, id: string }): string {
        return Buffer.from(JSON.stringify([created, id]), 'utf8').toString('base64url')
    },

    decodeCursor({ cursor }: { cursor: string }): { created: string, id: string } | null {
        try {
            const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
            if (Array.isArray(decoded) && typeof decoded[0] === 'string' && typeof decoded[1] === 'string') {
                return { created: decoded[0], id: decoded[1] }
            }
            return null
        }
        catch {
            return null
        }
    },
}

export type ConversationStatus = 'IDLE' | 'STREAMING' | 'ERROR'

export type ConversationView = {
    id: string
    created: string
    updated: string
    platformId: string
    projectId: string | null
    userId: string
    agentId: string | null
    flowRunId: string | null
    waitpointId: string | null
    aiCredits: number | null
    source: string
    title: string | null
    modelName: string | null
    modelTierId: string | null
    providerConfigId: string | null
    status: string
    activeRunId: string | null
    messages: unknown[]
    uiMessages: unknown[] | null
    summary: string | null
    summarizedUpToIndex: number | null
}
