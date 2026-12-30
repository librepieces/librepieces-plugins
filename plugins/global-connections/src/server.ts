import { defineServerPlugin, pluginError, PluginError, PluginPrincipal, PluginRequest } from '@librepieces/plugin-sdk/server'
import { z } from 'zod'
import { ConnectionIdSchema, ListGlobalConnectionsSchema, UpdateGlobalConnectionSchema, UpsertGlobalConnectionSchema } from './schema'

export default defineServerPlugin({
    id: 'global-connections',
    register(ctx) {
        ctx.plan.grant({ features: ['globalConnectionsEnabled'] })
        ctx.http.route({
            method: 'GET',
            path: '/global-connections',
            mount: 'api',
            access: 'platform-admin',
            principals: PRINCIPALS,
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const query = parse({ schema: ListGlobalConnectionsSchema, value: request.query })
                const page = await ctx.connections.listGlobal({
                    platformId: principal.platformId,
                    cursor: query.cursor ?? null,
                    limit: query.limit ?? DEFAULT_PAGE_SIZE,
                    pieceNames: query.pieceName,
                    displayName: query.displayName,
                    statuses: query.status,
                })
                return { body: page }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/global-connections',
            mount: 'api',
            access: 'platform-admin',
            principals: PRINCIPALS,
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const input = parse({ schema: UpsertGlobalConnectionSchema, value: request.body })
                const connection = await ctx.connections.upsertGlobal({ principal, ip: request.ip, input })
                return { status: 201, body: connection }
            },
        })
        ctx.http.route({
            method: 'POST',
            path: '/global-connections/:id',
            mount: 'api',
            access: 'platform-admin',
            principals: PRINCIPALS,
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const id = parse({ schema: ConnectionIdSchema, value: request.params.id })
                const update = parse({ schema: UpdateGlobalConnectionSchema, value: request.body })
                const connection = await ctx.connections.updateGlobal({ principal, id, update })
                return { body: connection }
            },
        })
        ctx.http.route({
            method: 'DELETE',
            path: '/global-connections/:id',
            mount: 'api',
            access: 'platform-admin',
            principals: PRINCIPALS,
            handler: async (request) => {
                const principal = requirePrincipal({ request })
                const id = parse({ schema: ConnectionIdSchema, value: request.params.id })
                await ctx.connections.deleteGlobal({ principal, ip: request.ip, id })
                return { status: 204 }
            },
        })
    },
})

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

const DEFAULT_PAGE_SIZE = 10

const PRINCIPALS: ('user' | 'api-key')[] = ['user', 'api-key']
