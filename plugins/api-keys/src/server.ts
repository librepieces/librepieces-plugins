import { defineServerPlugin, pluginError } from '@librepieces/plugin-sdk/server'
import type { PluginPrincipal, PluginRequest, Row, ServerContext } from '@librepieces/plugin-sdk/server'

export default defineServerPlugin({
    id: 'api-keys',
    register(ctx) {
        ctx.plan.grant({ features: ['apiKeysEnabled'] })
        ctx.database.migrations([
            {
                id: 'librepieces_api_keys_001_hashed_value_index',
                up: 'CREATE INDEX IF NOT EXISTS "librepieces_api_keys_hashed_value_idx" ON "api_key" ("hashedValue")',
            },
        ])
        ctx.http.route({
            method: 'GET',
            path: '/api-keys',
            mount: 'api',
            access: 'platform-admin',
            handler: async (request) => {
                const platformId = platformIdOf({ principal: request.principal })
                const rows = await ctx.database.query({
                    sql: `SELECT ${PUBLIC_COLUMNS} FROM "api_key" WHERE "platformId" = $1 ORDER BY "created" DESC, "id" DESC`,
                    params: [platformId],
                })
                return { body: { data: rows.map((row) => toApiKey({ row })), next: null, previous: null } }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/api-keys',
            mount: 'api',
            access: 'platform-admin',
            handler: async (request) => createApiKey({ ctx, request }),
        })
        ctx.http.route({
            method: 'DELETE',
            path: '/api-keys/:id',
            mount: 'api',
            access: 'platform-admin',
            handler: async (request) => {
                const platformId = platformIdOf({ principal: request.principal })
                const id = request.params.id ?? ''
                const deleted = await ctx.database.query({
                    sql: 'DELETE FROM "api_key" WHERE "id" = $1 AND "platformId" = $2 RETURNING "id"',
                    params: [id, platformId],
                })
                if (deleted.length === 0) {
                    throw pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType: 'ApiKey', entityId: id }, message: `api key ${id} not found` })
                }
                ctx.log.info('API key revoked', { apiKeyId: id, platformId })
                return { status: 200 }
            },
        })
    },
})

async function createApiKey({ ctx, request }: { ctx: ServerContext, request: PluginRequest }): Promise<{ status: number, body: ApiKeyWithValue }> {
    const platformId = platformIdOf({ principal: request.principal })
    const displayName = readDisplayName({ body: request.body })
    const generated = ctx.identity.generateApiKey()
    const rows = await ctx.database.query({
        sql: `INSERT INTO "api_key" ("id", "displayName", "platformId", "hashedValue", "truncatedValue", "lastUsedAt") VALUES ($1, $2, $3, $4, $5, NULL) RETURNING ${PUBLIC_COLUMNS}`,
        params: [ctx.ids.newId(), displayName, platformId, generated.hashedValue, generated.truncatedValue],
    })
    const row = rows[0]
    if (row === undefined) {
        throw pluginError({ status: 500, code: 'API_KEY_NOT_CREATED' })
    }
    const apiKey = toApiKey({ row })
    ctx.log.info('API key created', { apiKeyId: apiKey.id, platformId })
    return { status: 201, body: { ...apiKey, value: generated.value } }
}

function platformIdOf({ principal }: { principal: PluginPrincipal | null }): string {
    if (principal === null || principal.kind !== 'user') {
        throw pluginError({ status: 403, code: 'AUTHORIZATION', message: 'only platform admins can manage API keys' })
    }
    return principal.platformId
}

function readDisplayName({ body }: { body: unknown }): string {
    const value = typeof body === 'object' && body !== null && 'displayName' in body ? body.displayName : undefined
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw pluginError({ status: 400, code: 'VALIDATION', message: 'displayName is required' })
    }
    if (value.length > MAX_DISPLAY_NAME_LENGTH) {
        throw pluginError({ status: 400, code: 'VALIDATION', message: `displayName must be at most ${MAX_DISPLAY_NAME_LENGTH} characters` })
    }
    return value.trim()
}

function toApiKey({ row }: { row: Row }): ApiKey {
    return {
        id: String(row.id),
        created: toIso({ value: row.created }),
        updated: toIso({ value: row.updated }),
        displayName: String(row.displayName),
        platformId: String(row.platformId),
        truncatedValue: String(row.truncatedValue),
        lastUsedAt: typeof row.lastUsedAt === 'string' ? row.lastUsedAt : null,
    }
}

function toIso({ value }: { value: unknown }): string {
    if (value instanceof Date) {
        return value.toISOString()
    }
    const parsed = new Date(String(value))
    return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString()
}

const PUBLIC_COLUMNS = '"id", "created", "updated", "displayName", "platformId", "truncatedValue", "lastUsedAt"'
const MAX_DISPLAY_NAME_LENGTH = 255

type ApiKey = {
    id: string
    created: string
    updated: string
    displayName: string
    platformId: string
    truncatedValue: string
    lastUsedAt: string | null
}

type ApiKeyWithValue = ApiKey & { value: string }
