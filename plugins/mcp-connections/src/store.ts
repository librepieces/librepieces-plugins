import crypto from 'node:crypto'
import { Row, ServerContext, SqlExecutor } from '@librepieces/plugin-sdk/server'
import { AuthSummary, mcp, ServerAuth, ToolInfo } from './mcp'

export const store = {
    async listServers({ ctx, platformId }: { ctx: ServerContext, platformId: string }): Promise<ServerRecord[]> {
        const rows = await ctx.database.query({
            sql: `SELECT s.*, (SELECT count(*) FROM "${GRANT_TABLE}" g WHERE g."serverId" = s."id")::int AS "grantCount"
                  FROM "${SERVER_TABLE}" s WHERE s."platformId" = $1 ORDER BY s."displayName"`,
            params: [platformId],
        })
        return rows.map(toServer)
    },

    async availableServers({ ctx, platformId, projectId }: { ctx: ServerContext, platformId: string, projectId: string }): Promise<ServerRecord[]> {
        const rows = await ctx.database.query({
            sql: `SELECT s.*, 0 AS "grantCount" FROM "${SERVER_TABLE}" s
                  WHERE s."platformId" = $1 AND (s."projectId" IS NULL OR s."projectId" = $2) ORDER BY s."displayName"`,
            params: [platformId, projectId],
        })
        return rows.map(toServer)
    },

    async server({ ctx, platformId, id }: { ctx: ServerContext, platformId: string, id: string }): Promise<ServerRecord | null> {
        const [row] = await ctx.database.query({
            sql: `SELECT s.*, 0 AS "grantCount" FROM "${SERVER_TABLE}" s WHERE s."id" = $1 AND s."platformId" = $2`,
            params: [id, platformId],
        })
        return row === undefined ? null : toServer(row)
    },

    async serverAuth({ ctx, server }: { ctx: ServerContext, server: ServerRecord }): Promise<ServerAuth> {
        const [row] = await ctx.database.query({
            sql: `SELECT "authSealed" FROM "${SERVER_TABLE}" WHERE "id" = $1 AND "platformId" = $2`,
            params: [server.id, server.platformId],
        })
        const sealed = row === undefined ? null : row.authSealed
        if (typeof sealed !== 'string') {
            return { kind: 'none' }
        }
        return parseAuth({ text: await ctx.secrets.decrypt(sealed) })
    },

    async createServer({ ctx, input }: { ctx: ServerContext, input: NewServer }): Promise<string> {
        const id = ctx.ids.newId()
        await ctx.database.query({
            sql: `INSERT INTO "${SERVER_TABLE}" ("id", "platformId", "projectId", "displayName", "serverUrl", "authSealed", "authSummary")
                  VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
            params: [id, input.platformId, input.projectId, input.displayName, input.serverUrl, await ctx.secrets.encrypt(JSON.stringify(input.auth)), JSON.stringify(mcp.authSummary({ auth: input.auth }))],
        })
        return id
    },

    async updateServer({ ctx, platformId, id, changes }: { ctx: ServerContext, platformId: string, id: string, changes: ServerChanges }): Promise<void> {
        const sealed = changes.auth === undefined ? null : await ctx.secrets.encrypt(JSON.stringify(changes.auth))
        const summary = changes.auth === undefined ? null : JSON.stringify(mcp.authSummary({ auth: changes.auth }))
        await ctx.database.query({
            sql: `UPDATE "${SERVER_TABLE}" SET
                    "updated" = now(),
                    "displayName" = COALESCE($3, "displayName"),
                    "projectId" = CASE WHEN $4::boolean THEN $5 ELSE "projectId" END,
                    "serverUrl" = COALESCE($6, "serverUrl"),
                    "authSealed" = COALESCE($7, "authSealed"),
                    "authSummary" = COALESCE($8::jsonb, "authSummary"),
                    "enabledTools" = COALESCE($9::jsonb, "enabledTools")
                  WHERE "id" = $1 AND "platformId" = $2`,
            params: [
                id,
                platformId,
                changes.displayName ?? null,
                changes.projectId !== undefined,
                changes.projectId ?? null,
                changes.serverUrl ?? null,
                sealed,
                summary,
                changes.enabledTools === undefined ? null : JSON.stringify(changes.enabledTools),
            ],
        })
    },

    async saveDiscovery({ ctx, id, tools, error }: { ctx: ServerContext, id: string, tools: ToolInfo[] | null, error: string | null }): Promise<void> {
        await ctx.database.query({
            sql: `UPDATE "${SERVER_TABLE}" SET
                    "discoveredTools" = COALESCE($2::jsonb, "discoveredTools"),
                    "discoveredAt" = CASE WHEN $2::jsonb IS NULL THEN "discoveredAt" ELSE now() END,
                    "discoveryError" = $3
                  WHERE "id" = $1`,
            params: [id, tools === null ? null : JSON.stringify(tools), error],
        })
    },

    async deleteServer({ ctx, platformId, id }: { ctx: ServerContext, platformId: string, id: string }): Promise<boolean> {
        const rows = await ctx.database.query({
            sql: `DELETE FROM "${SERVER_TABLE}" WHERE "id" = $1 AND "platformId" = $2 RETURNING "id"`,
            params: [id, platformId],
        })
        return rows.length > 0
    },

    async listGrants({ ctx, platformId, serverId }: { ctx: ServerContext, platformId: string, serverId: string }): Promise<GrantRecord[]> {
        const rows = await ctx.database.query({
            sql: `SELECT g.*, p."displayName" AS "projectName" FROM "${GRANT_TABLE}" g
                  LEFT JOIN "project" p ON p."id" = g."projectId"
                  WHERE g."platformId" = $1 AND g."serverId" = $2 ORDER BY g."created" DESC`,
            params: [platformId, serverId],
        })
        return rows.map(toGrant)
    },

    async grant({ ctx, platformId, id }: { ctx: ServerContext, platformId: string, id: string }): Promise<GrantRecord | null> {
        const [row] = await ctx.database.query({
            sql: `SELECT g.*, NULL AS "projectName" FROM "${GRANT_TABLE}" g WHERE g."id" = $1 AND g."platformId" = $2`,
            params: [id, platformId],
        })
        return row === undefined ? null : toGrant(row)
    },

    async grantByToken({ ctx, id, token }: { ctx: ServerContext, id: string, token: string }): Promise<GrantRecord | null> {
        const [row] = await ctx.database.query({
            sql: `SELECT g.*, NULL AS "projectName" FROM "${GRANT_TABLE}" g WHERE g."id" = $1 AND g."tokenHash" = $2`,
            params: [id, hashToken({ token })],
        })
        return row === undefined ? null : toGrant(row)
    },

    async createGrant({ ctx, input }: { ctx: ServerContext, input: NewGrant }): Promise<{ id: string, token: string }> {
        const id = ctx.ids.newId()
        const token = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`
        await ctx.database.query({
            sql: `INSERT INTO "${GRANT_TABLE}" ("id", "platformId", "projectId", "serverId", "toolName", "tokenHash", "allowedTools", "createdBy")
                  VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
            params: [id, input.platformId, input.projectId, input.serverId, input.toolName, hashToken({ token }), JSON.stringify(input.allowedTools), input.createdBy],
        })
        return { id, token }
    },

    async updateGrant({ ctx, platformId, id, toolName, allowedTools }: { ctx: ServerContext, platformId: string, id: string, toolName: string, allowedTools: string[] }): Promise<void> {
        await ctx.database.query({
            sql: `UPDATE "${GRANT_TABLE}" SET "updated" = now(), "toolName" = $3, "allowedTools" = $4::jsonb WHERE "id" = $1 AND "platformId" = $2`,
            params: [id, platformId, toolName, JSON.stringify(allowedTools)],
        })
    },

    async deleteGrant({ ctx, platformId, id }: { ctx: ServerContext, platformId: string, id: string }): Promise<boolean> {
        const rows = await ctx.database.query({
            sql: `DELETE FROM "${GRANT_TABLE}" WHERE "id" = $1 AND "platformId" = $2 RETURNING "id"`,
            params: [id, platformId],
        })
        return rows.length > 0
    },

    async touchGrant({ db, id }: { db: SqlExecutor, id: string }): Promise<void> {
        await db.query({
            sql: `UPDATE "${GRANT_TABLE}" SET "lastUsedAt" = now() WHERE "id" = $1 AND ("lastUsedAt" IS NULL OR "lastUsedAt" < now() - interval '1 minute')`,
            params: [id],
        })
    },

    async projects({ ctx, platformId }: { ctx: ServerContext, platformId: string }): Promise<{ id: string, displayName: string }[]> {
        const rows = await ctx.database.query({
            sql: `SELECT "id", "displayName" FROM "project" WHERE "platformId" = $1 AND "deleted" IS NULL ORDER BY "displayName"`,
            params: [platformId],
        })
        return rows.map((row) => ({ id: str({ row, key: 'id' }), displayName: str({ row, key: 'displayName' }) }))
    },
}

function toServer(row: Row): ServerRecord {
    return {
        id: str({ row, key: 'id' }),
        created: date({ row, key: 'created' }) ?? '',
        updated: date({ row, key: 'updated' }) ?? '',
        platformId: str({ row, key: 'platformId' }),
        projectId: nullableStr({ row, key: 'projectId' }),
        displayName: str({ row, key: 'displayName' }),
        serverUrl: str({ row, key: 'serverUrl' }),
        auth: authSummaryOf({ value: row.authSummary }),
        enabledTools: stringList({ value: row.enabledTools }),
        discoveredTools: toolList({ value: row.discoveredTools }),
        discoveredAt: date({ row, key: 'discoveredAt' }),
        discoveryError: nullableStr({ row, key: 'discoveryError' }),
        grantCount: typeof row.grantCount === 'number' ? row.grantCount : Number(row.grantCount ?? 0),
    }
}

function toGrant(row: Row): GrantRecord {
    return {
        id: str({ row, key: 'id' }),
        created: date({ row, key: 'created' }) ?? '',
        platformId: str({ row, key: 'platformId' }),
        projectId: str({ row, key: 'projectId' }),
        projectName: nullableStr({ row, key: 'projectName' }),
        serverId: str({ row, key: 'serverId' }),
        toolName: str({ row, key: 'toolName' }),
        allowedTools: stringList({ value: row.allowedTools }),
        lastUsedAt: date({ row, key: 'lastUsedAt' }),
    }
}

function parseAuth({ text }: { text: string }): ServerAuth {
    const value: unknown = JSON.parse(text)
    if (typeof value !== 'object' || value === null || !('kind' in value)) {
        return { kind: 'none' }
    }
    if (value.kind === 'bearer' && 'token' in value && typeof value.token === 'string') {
        return { kind: 'bearer', token: value.token }
    }
    if (value.kind === 'headers' && 'headers' in value && typeof value.headers === 'object' && value.headers !== null) {
        return { kind: 'headers', headers: Object.fromEntries(Object.entries(value.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) }
    }
    return { kind: 'none' }
}

function authSummaryOf({ value }: { value: unknown }): AuthSummary {
    if (typeof value !== 'object' || value === null || !('kind' in value)) {
        return { kind: 'none', headerNames: [] }
    }
    const kind = value.kind === 'bearer' || value.kind === 'headers' ? value.kind : 'none'
    const headerNames = 'headerNames' in value ? stringList({ value: value.headerNames }) : []
    return { kind, headerNames }
}

function stringList({ value }: { value: unknown }): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function toolList({ value }: { value: unknown }): ToolInfo[] {
    return Array.isArray(value) ? mcp.toolInfo({ tools: value }) : []
}

function str({ row, key }: { row: Row, key: string }): string {
    const value = row[key]
    return typeof value === 'string' ? value : String(value ?? '')
}

function nullableStr({ row, key }: { row: Row, key: string }): string | null {
    const value = row[key]
    return typeof value === 'string' ? value : null
}

function date({ row, key }: { row: Row, key: string }): string | null {
    const value = row[key]
    if (value instanceof Date) {
        return value.toISOString()
    }
    return typeof value === 'string' ? value : null
}

function hashToken({ token }: { token: string }): string {
    return crypto.createHash('sha256').update(token).digest('hex')
}

const SERVER_TABLE = 'librepieces_mcp_connections_server'
const GRANT_TABLE = 'librepieces_mcp_connections_grant'
const TOKEN_PREFIX = 'lpmcp_'

export const MIGRATIONS = [
    {
        id: 'mcp_connections_001_server',
        up: `CREATE TABLE IF NOT EXISTS "${SERVER_TABLE}" (
            "id" varchar(21) PRIMARY KEY,
            "created" timestamptz NOT NULL DEFAULT now(),
            "updated" timestamptz NOT NULL DEFAULT now(),
            "platformId" varchar(21) NOT NULL,
            "projectId" varchar(21),
            "displayName" varchar(255) NOT NULL,
            "serverUrl" varchar(2048) NOT NULL,
            "authSealed" text NOT NULL,
            "authSummary" jsonb NOT NULL,
            "enabledTools" jsonb NOT NULL DEFAULT '[]'::jsonb,
            "discoveredTools" jsonb NOT NULL DEFAULT '[]'::jsonb,
            "discoveredAt" timestamptz,
            "discoveryError" text
        )`,
    },
    {
        id: 'mcp_connections_002_server_scope_idx',
        up: `CREATE INDEX IF NOT EXISTS "idx_librepieces_mcp_connections_server_scope" ON "${SERVER_TABLE}" ("platformId", "projectId")`,
    },
    {
        id: 'mcp_connections_003_grant',
        up: `CREATE TABLE IF NOT EXISTS "${GRANT_TABLE}" (
            "id" varchar(21) PRIMARY KEY,
            "created" timestamptz NOT NULL DEFAULT now(),
            "updated" timestamptz NOT NULL DEFAULT now(),
            "platformId" varchar(21) NOT NULL,
            "projectId" varchar(21) NOT NULL,
            "serverId" varchar(21) NOT NULL REFERENCES "${SERVER_TABLE}" ("id") ON DELETE CASCADE,
            "toolName" varchar(255) NOT NULL,
            "tokenHash" varchar(64) NOT NULL UNIQUE,
            "allowedTools" jsonb NOT NULL DEFAULT '[]'::jsonb,
            "createdBy" varchar(21),
            "lastUsedAt" timestamptz
        )`,
    },
    {
        id: 'mcp_connections_004_grant_server_idx',
        up: `CREATE INDEX IF NOT EXISTS "idx_librepieces_mcp_connections_grant_server" ON "${GRANT_TABLE}" ("serverId")`,
    },
]

export type ServerRecord = {
    id: string
    created: string
    updated: string
    platformId: string
    projectId: string | null
    displayName: string
    serverUrl: string
    auth: AuthSummary
    enabledTools: string[]
    discoveredTools: ToolInfo[]
    discoveredAt: string | null
    discoveryError: string | null
    grantCount: number
}

export type GrantRecord = {
    id: string
    created: string
    platformId: string
    projectId: string
    projectName: string | null
    serverId: string
    toolName: string
    allowedTools: string[]
    lastUsedAt: string | null
}

export type NewServer = {
    platformId: string
    projectId: string | null
    displayName: string
    serverUrl: string
    auth: ServerAuth
}

export type ServerChanges = {
    displayName?: string
    projectId?: string | null
    serverUrl?: string
    auth?: ServerAuth
    enabledTools?: string[]
}

export type NewGrant = {
    platformId: string
    projectId: string
    serverId: string
    toolName: string
    allowedTools: string[]
    createdBy: string | null
}
