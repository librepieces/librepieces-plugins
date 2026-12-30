import { ServerContext } from '@librepieces/plugin-sdk/server'
import { db } from './db'
import { http } from './http'
import { ImportMemoryRequest, InstructMemoryRequest, memoryLimits, UpdateMemoryRequest } from './schemas'

export const memory = {
    async read({ ctx, platformId, userId }: { ctx: ServerContext, platformId: string, userId: string }): Promise<UserMemoryView> {
        const [row] = await ctx.database.query({
            sql: 'SELECT "instructions", "memories", "importNudgeShownAt" FROM "user_memory" WHERE "platformId" = $1 AND "userId" = $2',
            params: [platformId, userId],
        })
        if (row === undefined) {
            return { instructions: null, memories: [], importNudgeShownAt: null }
        }
        return {
            instructions: db.nullableStr(row, 'instructions'),
            memories: db.strings(row, 'memories'),
            importNudgeShownAt: row.importNudgeShownAt === null || row.importNudgeShownAt === undefined ? null : db.iso(row.importNudgeShownAt),
        }
    },

    async append({ ctx, platformId, userId, entries }: { ctx: ServerContext, platformId: string, userId: string, entries: string[] }): Promise<UserMemoryView> {
        const current = await memory.read({ ctx, platformId, userId })
        return write({ ctx, platformId, userId, instructions: current.instructions, memories: merged({ current: current.memories, added: entries, removed: [] }) })
    },

    register({ ctx }: { ctx: ServerContext }): void {
        ctx.http.route({
            method: 'GET',
            path: '/agents/memory',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { userId, platformId } = http.user(request)
                return { body: toResponse({ view: await memory.read({ ctx, platformId, userId }) }) }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/agents/memory',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { userId, platformId } = http.user(request)
                const body = http.body({ schema: UpdateMemoryRequest, request })
                const current = await memory.read({ ctx, platformId, userId })
                const memories = body.memories === undefined
                    ? current.memories
                    : merged({
                        current: current.memories,
                        added: body.memories.next.filter((entry) => !body.memories?.base.includes(entry)),
                        removed: body.memories.base.filter((entry) => !body.memories?.next.includes(entry)),
                    })
                const saved = await write({ ctx, platformId, userId, instructions: normalizedText({ value: body.instructions }), memories })
                return { body: toResponse({ view: saved }) }
            },
        })
        ctx.http.route({
            method: 'GET',
            path: '/agents/memory/import-nudge',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { userId, platformId } = http.user(request)
                const current = await memory.read({ ctx, platformId, userId })
                const [counted] = await ctx.database.query({
                    sql: 'SELECT COUNT(*)::int AS "total" FROM "agent_conversation" WHERE "platformId" = $1 AND "userId" = $2 AND "source" = \'CHAT\'',
                    params: [platformId, userId],
                })
                const total = counted === undefined ? 0 : db.nullableNum(counted, 'total') ?? 0
                return { body: { eligible: current.importNudgeShownAt === null && current.memories.length === 0 && total >= IMPORT_NUDGE_MIN_CONVERSATIONS } }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/agents/memory/import-nudge/claim',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { userId, platformId } = http.user(request)
                const claimed = await ctx.database.query({
                    sql: `INSERT INTO "user_memory" ("id", "created", "updated", "platformId", "userId", "instructions", "memories", "importNudgeShownAt")
                          VALUES ($1, now(), now(), $2, $3, NULL, '[]'::jsonb, now())
                          ON CONFLICT ("platformId", "userId") DO UPDATE SET "importNudgeShownAt" = now(), "updated" = now()
                          WHERE "user_memory"."importNudgeShownAt" IS NULL
                          RETURNING "id"`,
                    params: [ctx.ids.newId(), platformId, userId],
                })
                return { body: { claimed: claimed.length > 0 } }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/agents/memory/import',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { userId, platformId } = http.user(request)
                const body = http.body({ schema: ImportMemoryRequest, request })
                const entries = body.text.split(/\r?\n/).map((line) => line.replace(LIST_MARKER, '').trim()).filter((line) => line.length > 0)
                return { body: toResponse({ view: await memory.append({ ctx, platformId, userId, entries }) }) }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/agents/memory/instruct',
            mount: 'api',
            access: 'platform-user',
            handler: async (request) => {
                const { userId, platformId } = http.user(request)
                const body = http.body({ schema: InstructMemoryRequest, request })
                return { body: toResponse({ view: await memory.append({ ctx, platformId, userId, entries: [body.instruction] }) }) }
            },
        })
    },
}

async function write({ ctx, platformId, userId, instructions, memories }: { ctx: ServerContext, platformId: string, userId: string, instructions: string | null, memories: string[] }): Promise<UserMemoryView> {
    const [row] = await ctx.database.query({
        sql: `INSERT INTO "user_memory" ("id", "created", "updated", "platformId", "userId", "instructions", "memories")
              VALUES ($1, now(), now(), $2, $3, $4, $5::jsonb)
              ON CONFLICT ("platformId", "userId") DO UPDATE SET "instructions" = EXCLUDED."instructions", "memories" = EXCLUDED."memories", "updated" = now()
              RETURNING "importNudgeShownAt"`,
        params: [ctx.ids.newId(), platformId, userId, instructions, db.json(memories)],
    })
    const shownAt = row?.importNudgeShownAt
    return { instructions, memories, importNudgeShownAt: shownAt === null || shownAt === undefined ? null : db.iso(shownAt) }
}

function merged({ current, added, removed }: { current: string[], added: string[], removed: string[] }): string[] {
    const kept = current.filter((entry) => !removed.includes(entry))
    const fresh = added.map((entry) => entry.trim().slice(0, memoryLimits.maxMemoryLength)).filter((entry) => entry.length > 0)
    const unique = [...new Set([...kept, ...fresh])]
    return unique.slice(Math.max(unique.length - memoryLimits.maxMemories, 0))
}

function normalizedText({ value }: { value: string | null }): string | null {
    if (value === null) {
        return null
    }
    const trimmed = value.trim()
    return trimmed.length === 0 ? null : trimmed
}

function toResponse({ view }: { view: UserMemoryView }): { instructions: string | null, memories: string[] } {
    return { instructions: view.instructions, memories: view.memories }
}

const IMPORT_NUDGE_MIN_CONVERSATIONS = 3
const LIST_MARKER = /^\s*(?:[-*•]|\d+[.)])\s+/

export type UserMemoryView = {
    instructions: string | null
    memories: string[]
    importNudgeShownAt: string | null
}
