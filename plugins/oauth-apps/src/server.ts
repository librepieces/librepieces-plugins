import { defineServerPlugin, pluginError } from '@librepieces/plugin-sdk/server'
import type { PlatformOAuth2TokenRequest, PlatformOAuth2TokenResult, PluginError, PluginPrincipal, PluginRequest, Row, ServerContext } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { ListOAuthAppsSchema, OAuthAppIdSchema, UpsertOAuthAppSchema } from './schema'
import { oauthToken } from './token'

export default defineServerPlugin({
    id: 'oauth-apps',
    register(ctx) {
        ctx.plan.grant({ features: ['managePiecesEnabled'] })
        ctx.oauth2.providePlatformApps({
            requestToken: async (request) => requestToken({ ctx, request }),
        })
        ctx.http.route({
            method: 'GET',
            path: '/oauth-apps',
            mount: 'api',
            access: 'platform-user',
            principals: PRINCIPALS,
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const query = parse({ schema: ListOAuthAppsSchema, value: request.query })
                const limit = Math.min(query.limit ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
                const after = query.cursor === undefined ? null : decodeCursor({ cursor: query.cursor })
                const rows = await ctx.database.query({
                    sql: `SELECT ${PUBLIC_COLUMNS} FROM "oauth_app" WHERE "platformId" = $1 AND ($2::varchar IS NULL OR "pieceName" > $2::varchar) ORDER BY "pieceName" ASC LIMIT $3`,
                    params: [principal.platformId, after, limit + 1],
                })
                const page = rows.slice(0, limit).map((row) => toOAuthApp({ row }))
                const last = page[page.length - 1]
                const next = rows.length > limit && last !== undefined ? encodeCursor({ pieceName: last.pieceName }) : null
                return { body: { data: page, next, previous: null } }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/oauth-apps',
            mount: 'api',
            access: 'platform-admin',
            principals: PRINCIPALS,
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const input = parse({ schema: UpsertOAuthAppSchema, value: request.body })
                const sealedSecret = await ctx.secrets.encrypt(input.clientSecret)
                const rows = await ctx.database.query({
                    sql: `INSERT INTO "oauth_app" ("id", "created", "updated", "pieceName", "platformId", "clientId", "clientSecret")
                          VALUES ($1, now(), now(), $2, $3, $4, $5::jsonb)
                          ON CONFLICT ("platformId", "pieceName") DO UPDATE SET "clientId" = EXCLUDED."clientId", "clientSecret" = EXCLUDED."clientSecret", "updated" = now()
                          RETURNING ${PUBLIC_COLUMNS}`,
                    params: [ctx.ids.newId(), input.pieceName, principal.platformId, input.clientId, sealedSecret],
                })
                const row = rows[0]
                if (row === undefined) {
                    throw pluginError({ status: 500, code: 'OAUTH_APP_NOT_SAVED' })
                }
                const app = toOAuthApp({ row })
                ctx.log.info('OAuth2 app saved', { oauthAppId: app.id, pieceName: app.pieceName, platformId: app.platformId })
                return { body: app }
            },
        })
        ctx.http.route({
            method: 'DELETE',
            path: '/oauth-apps/:id',
            mount: 'api',
            access: 'platform-admin',
            principals: PRINCIPALS,
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const id = parse({ schema: OAuthAppIdSchema, value: request.params.id })
                const deleted = await ctx.database.query({
                    sql: 'DELETE FROM "oauth_app" WHERE "id" = $1 AND "platformId" = $2 RETURNING "id"',
                    params: [id, principal.platformId],
                })
                if (deleted.length === 0) {
                    throw pluginError({ status: 404, code: 'ENTITY_NOT_FOUND', params: { entityType: 'OAuthApp', entityId: id }, message: `OAuth2 app ${id} not found` })
                }
                ctx.log.info('OAuth2 app deleted', { oauthAppId: id, platformId: principal.platformId })
                return { status: 200 }
            },
        })
    },
})

async function requestToken({ ctx, request }: { ctx: ServerContext, request: PlatformOAuth2TokenRequest }): Promise<PlatformOAuth2TokenResult> {
    const rows = await ctx.database.query({
        sql: 'SELECT "clientId", "clientSecret" FROM "oauth_app" WHERE "platformId" = $1 AND "pieceName" = $2',
        params: [request.platformId, request.pieceName],
    })
    const app = rows[0]
    if (app === undefined || app.clientId !== request.clientId) {
        return {
            ok: false,
            status: 400,
            error: 'invalid_grant',
            description: `The platform OAuth2 app for ${request.pieceName} was removed or its client ID changed. Reconnect the connection.`,
        }
    }
    const clientSecret = await ctx.secrets.decrypt(sealedOf({ value: app.clientSecret }))
    const { form, headers } = oauthToken.buildTokenRequest({ request, clientSecret })
    const response = await settle(ctx.outbound.request({ method: 'POST', url: request.tokenUrl, form, headers, timeoutMs: TOKEN_TIMEOUT_MS }))
    if (response.error !== null) {
        ctx.log.warn('OAuth2 token request failed', { pieceName: request.pieceName, platformId: request.platformId, message: response.error.message })
        return { ok: false, status: 502, error: 'token_request_failed', description: response.error.message }
    }
    const result = oauthToken.readTokenResponse({ status: response.data.status, text: response.data.text })
    if (!result.ok) {
        ctx.log.warn('OAuth2 token endpoint refused the request', { pieceName: request.pieceName, platformId: request.platformId, status: result.status, error: result.error })
    }
    return result
}

function sealedOf({ value }: { value: unknown }): string {
    return typeof value === 'string' ? value : JSON.stringify(value)
}

async function settle<T>(promise: Promise<T>): Promise<{ data: T, error: null } | { data: null, error: Error }> {
    try {
        return { data: await promise, error: null }
    }
    catch (error) {
        return { data: null, error: error instanceof Error ? error : new Error(String(error)) }
    }
}

function toOAuthApp({ row }: { row: Row }): OAuthApp {
    return {
        id: String(row.id),
        created: toIso({ value: row.created }),
        updated: toIso({ value: row.updated }),
        pieceName: String(row.pieceName),
        platformId: String(row.platformId),
        clientId: String(row.clientId),
    }
}

function toIso({ value }: { value: unknown }): string {
    if (value instanceof Date) {
        return value.toISOString()
    }
    const parsed = new Date(String(value))
    return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString()
}

function encodeCursor({ pieceName }: { pieceName: string }): string {
    return Buffer.from(pieceName, 'utf8').toString('base64url')
}

function decodeCursor({ cursor }: { cursor: string }): string {
    return Buffer.from(cursor, 'base64url').toString('utf8')
}

function requirePrincipal({ request }: { request: PluginRequest }): PluginPrincipal {
    if (request.principal === null) {
        throw pluginError({ status: 403, code: 'AUTHORIZATION', message: 'Authentication required' })
    }
    return request.principal
}

function parse<S extends z.ZodType>({ schema, value }: { schema: S, value: unknown }): z.output<S> {
    const result = schema.safeParse(value)
    if (!result.success) {
        throw validation({ message: z.prettifyError(result.error) })
    }
    return result.data
}

function validation({ message }: { message: string }): PluginError {
    return pluginError({ status: 400, code: 'VALIDATION', message })
}

const PUBLIC_COLUMNS = '"id", "created", "updated", "pieceName", "platformId", "clientId"'
const DEFAULT_PAGE_SIZE = 10
const MAX_PAGE_SIZE = 1000
const TOKEN_TIMEOUT_MS = 20_000
const PRINCIPALS: ('user' | 'api-key')[] = ['user', 'api-key']

type OAuthApp = {
    id: string
    created: string
    updated: string
    pieceName: string
    platformId: string
    clientId: string
}
