import { Row, ServerContext, SqlExecutor } from '@librepieces/plugin-sdk/server'
import { AgentConfig } from './agent-schemas'
import { db } from './db'
import { http } from './http'

export const agentStore = {
    async findOnPlatform({ tx, id, platformId, lock }: { tx: SqlExecutor, id: string, platformId: string, lock: boolean }): Promise<Row | null> {
        const [row] = await tx.query({
            sql: `SELECT a.*, p."displayName" AS "projectDisplayName", p."type" AS "projectType"
                  FROM "agent" a JOIN "project" p ON p."id" = a."projectId"
                  WHERE a."id" = $1 AND p."platformId" = $2${lock ? ' FOR UPDATE OF a' : ''}`,
            params: [id, platformId],
        })
        return row ?? null
    },

    async findByExternalId({ tx, projectId, externalId }: { tx: SqlExecutor, projectId: string, externalId: string }): Promise<Row | null> {
        const [row] = await tx.query({
            sql: `SELECT a.*, p."displayName" AS "projectDisplayName", p."type" AS "projectType"
                  FROM "agent" a JOIN "project" p ON p."id" = a."projectId"
                  WHERE a."projectId" = $1 AND a."externalId" = $2`,
            params: [projectId, externalId],
        })
        return row ?? null
    },

    async readable({ ctx, user, id }: { ctx: ServerContext, user: AgentUser, id: string }): Promise<Row> {
        const row = await agentStore.findOnPlatform({ tx: ctx.database, id, platformId: user.platformId, lock: false })
        if (row === null || !(await agentStore.canSee({ ctx, user, row }))) {
            throw http.notFound({ entityType: 'agent', id })
        }
        return row
    },

    async canSee({ ctx, user, row }: { ctx: ServerContext, user: AgentUser, row: Row }): Promise<boolean> {
        const projectId = db.str(row, 'projectId')
        const allowed = await hasPermission({ ctx, user, projectId, permission: 'READ_AGENT' })
        if (!allowed) {
            return false
        }
        if (db.str(row, 'visibility') !== 'RESTRICTED' || db.str(row, 'ownerId') === user.userId || db.strings(row, 'sharedWithUserIds').includes(user.userId)) {
            return true
        }
        return isPlatformAdmin({ ctx, user })
    },

    async assertPermission({ ctx, user, projectId, permission }: { ctx: ServerContext, user: AgentUser, projectId: string, permission: 'READ_AGENT' | 'WRITE_AGENT' }): Promise<void> {
        await ctx.access.assertProjectPermission({ principal: principalOf({ user, projectId }), projectId, permission })
    },

    hasPermission,

    async assertCanManage({ ctx, user, row, action }: { ctx: ServerContext, user: AgentUser, row: Row, action: string }): Promise<void> {
        if (db.str(row, 'ownerId') === user.userId) {
            return
        }
        const role = await ctx.access.getRole({ userId: user.userId, projectId: db.str(row, 'projectId') })
        if (role !== null && role.type === 'DEFAULT' && role.name === PROJECT_ADMIN_ROLE) {
            return
        }
        throw http.forbidden({ message: `Only the agent's creator or a project admin can ${action} this agent` })
    },

    async nonMembers({ ctx, platformId, projectId, userIds }: { ctx: ServerContext, platformId: string, projectId: string, userIds: string[] }): Promise<string[]> {
        const unique = [...new Set(userIds)]
        if (unique.length === 0) {
            return []
        }
        const rows = await ctx.database.query({ sql: 'SELECT "id" FROM "user" WHERE "id" = ANY($1::varchar[]) AND "platformId" = $2', params: [unique, platformId] })
        const onPlatform = new Set(rows.map((row) => db.str(row, 'id')))
        const checks = await Promise.all(unique.map(async (userId) => ({
            userId,
            member: onPlatform.has(userId) && (await ctx.access.getRole({ userId, projectId })) !== null,
        })))
        return checks.filter((check) => !check.member).map((check) => check.userId)
    },

    config({ row, key }: { row: Row, key: 'draft' | 'published' }): AgentConfig | null {
        const value = db.record(row[key])
        if (value === null) {
            return null
        }
        const parsed = AgentConfig.safeParse(value)
        return parsed.success ? parsed.data : null
    },

    runnableConfig({ row }: { row: Row }): AgentConfig {
        return agentStore.config({ row, key: 'published' }) ?? agentStore.config({ row, key: 'draft' }) ?? EMPTY_CONFIG
    },

    toApi({ row }: { row: Row }): Record<string, unknown> {
        return {
            ...baseFields({ row }),
            draft: agentStore.config({ row, key: 'draft' }) ?? EMPTY_CONFIG,
            published: agentStore.config({ row, key: 'published' }),
        }
    },

    toSummary({ row }: { row: Row }): Record<string, unknown> {
        const config = agentStore.config({ row, key: 'draft' }) ?? EMPTY_CONFIG
        return {
            ...baseFields({ row }),
            isPublished: row.published !== null && row.published !== undefined,
            toolCount: config.tools.length,
            toolPieceNames: [...new Set(config.tools.flatMap((tool) => tool.type === 'PIECE' ? [tool.pieceMetadata.pieceName] : []))],
            toolTypes: [...new Set(config.tools.map((tool) => tool.type))],
            projectDisplayName: db.nullableStr(row, 'projectDisplayName') ?? '',
            projectIsPrivate: db.nullableStr(row, 'projectType') === 'PERSONAL',
        }
    },

    async publishedFlowsUsing({ tx, projectId, externalId }: { tx: SqlExecutor, projectId: string, externalId: string }): Promise<AgentUsage> {
        const rows = await tx.query({
            sql: `SELECT f."id", fv."displayName" FROM "flow" f JOIN "flow_version" fv ON fv."id" = f."publishedVersionId"
                  WHERE f."projectId" = $1 AND $2 = ANY(fv."agentIds")
                  ORDER BY fv."displayName"`,
            params: [projectId, externalId],
        })
        const flows = rows.map((row) => ({ id: db.str(row, 'id'), displayName: db.str(row, 'displayName') }))
        return { total: flows.length, names: flows.map((flow) => flow.displayName), flows }
    },
}

function baseFields({ row }: { row: Row }): Record<string, unknown> {
    return {
        id: db.str(row, 'id'),
        created: db.iso(row.created),
        updated: db.iso(row.updated),
        projectId: db.str(row, 'projectId'),
        ownerId: db.str(row, 'ownerId'),
        externalId: db.str(row, 'externalId'),
        folderId: db.nullableStr(row, 'folderId'),
        displayName: db.str(row, 'displayName'),
        description: db.nullableStr(row, 'description'),
        icon: db.str(row, 'icon'),
        color: db.str(row, 'color'),
        visibility: db.str(row, 'visibility'),
        sharedWithUserIds: db.strings(row, 'sharedWithUserIds'),
    }
}

async function hasPermission({ ctx, user, projectId, permission }: { ctx: ServerContext, user: AgentUser, projectId: string, permission: 'READ_AGENT' | 'WRITE_AGENT' }): Promise<boolean> {
    try {
        await ctx.access.assertProjectPermission({ principal: principalOf({ user, projectId }), projectId, permission })
        return true
    }
    catch {
        return false
    }
}

function principalOf({ user, projectId }: { user: AgentUser, projectId: string }): { kind: 'user', id: string, userId: string, platformId: string, projectId: string } {
    return { kind: 'user', id: user.userId, userId: user.userId, platformId: user.platformId, projectId }
}

async function isPlatformAdmin({ ctx, user }: { ctx: ServerContext, user: AgentUser }): Promise<boolean> {
    const [row] = await ctx.database.query({ sql: 'SELECT "platformRole" FROM "user" WHERE "id" = $1 AND "platformId" = $2', params: [user.userId, user.platformId] })
    return row !== undefined && db.nullableStr(row, 'platformRole') === 'ADMIN'
}

const PROJECT_ADMIN_ROLE = 'Admin'
const EMPTY_CONFIG: AgentConfig = { instructions: '', provider: null, providerConfigId: null, modelName: null, modelTierId: null, maxSteps: 20, tools: [], structuredOutput: [] }

export type AgentUser = {
    userId: string
    platformId: string
}

export type AgentUsage = {
    total: number
    names: string[]
    flows: { id: string, displayName: string }[]
}
